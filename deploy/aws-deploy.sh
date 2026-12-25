#!/usr/bin/env bash
# One-command AWS deploy: single EC2 host (Ubuntu 24.04, t3.small) running
# Postgres + Redis + app + Caddy via docker compose, with an Elastic IP and
# HTTPS on <ip>.sslip.io. Re-running only re-uploads the source; the host picks it
# up within ~30 s.
#
#   bash deploy/aws-deploy.sh            # create or update
#   OPERATOR_IP=1.2.3.4 bash deploy/...   # IP allowed to reach Postgres/Redis (default: your public IP)
set -euo pipefail
cd "$(dirname "$0")/.."
export AWS_PAGER="" MSYS_NO_PATHCONV=1   # stop Git Bash rewriting /dev/sda1
REGION=${AWS_REGION:-ap-south-1}
NAME=tomato
TYPE=${INSTANCE_TYPE:-t3.small}
STATE=deploy/.aws-state.env          # git-ignored: ids + generated secrets
touch "$STATE"; source "$STATE"
save() { grep -v "^$1=" "$STATE" > "$STATE.tmp" || true; echo "$1=$2" >> "$STATE.tmp"; mv "$STATE.tmp" "$STATE"; eval "$1=\$2"; }
rand() { node -e "console.log(require('crypto').randomBytes(${1:-24}).toString('hex'))"; }
aws_() { aws --region "$REGION" "$@"; }
native() { if command -v cygpath >/dev/null; then cygpath -m "$1"; else echo "$1"; fi; }   # Windows aws.exe needs native paths

ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
OPERATOR_IP=${OPERATOR_IP:-$(curl -fsS https://api.ipify.org)}

# ---- secrets (generated once) ----
[ -n "${PG_PASSWORD:-}" ]    || save PG_PASSWORD "$(rand 18)"
[ -n "${REDIS_PASSWORD:-}" ] || save REDIS_PASSWORD "$(rand 18)"
[ -n "${JWT_SECRET:-}" ]     || save JWT_SECRET "$(rand 32)"
[ -n "${ADMIN_PASSWORD:-}" ] || save ADMIN_PASSWORD "$(rand 12)"
ADMIN_EMAIL=${ADMIN_EMAIL:-admin@tomato.local}; save ADMIN_EMAIL "$ADMIN_EMAIL"

# ---- source bundle -> private S3 bucket ----
[ -n "${BUCKET:-}" ] || save BUCKET "$NAME-deploy-$ACCOUNT-$(rand 3)"
if ! aws_ s3api head-bucket --bucket "$BUCKET" >/dev/null 2>&1; then
  aws_ s3api create-bucket --bucket "$BUCKET" --create-bucket-configuration LocationConstraint="$REGION" >/dev/null
  aws_ s3api put-public-access-block --bucket "$BUCKET" --public-access-block-configuration \
    BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
fi
TGZ=$(mktemp -d)/src.tgz
tar czf "$TGZ" --exclude=node_modules --exclude=.git --exclude=.env --exclude='deploy/.aws-state*' \
  --exclude='*.log' --exclude=.pgdata package.json package-lock.json tsconfig.json Dockerfile .dockerignore src scripts deploy README.md
aws_ s3 cp "$(native "$TGZ")" "s3://$BUCKET/src.tgz" --quiet
echo "uploaded source ($(wc -c < "$TGZ") bytes) to s3://$BUCKET/src.tgz"

if [ -n "${INSTANCE_ID:-}" ] && [ "$(aws_ ec2 describe-instances --instance-ids "$INSTANCE_ID" --query 'Reservations[0].Instances[0].State.Name' --output text 2>/dev/null)" = running ]; then
  echo "instance $INSTANCE_ID already running; it redeploys from S3 within ~30 s"
  echo "URL: https://${PUBLIC_IP//./-}.sslip.io"
  exit 0
fi

# presigned GET, max 7 days for IAM-user credentials (re-run this script to refresh)
SOURCE_URL=$(aws_ s3 presign "s3://$BUCKET/src.tgz" --expires-in 604800)

# ---- network ----
VPC=$(aws_ ec2 describe-vpcs --filters Name=isDefault,Values=true --query 'Vpcs[0].VpcId' --output text)
if [ -z "${SG_ID:-}" ]; then
  save SG_ID "$(aws_ ec2 create-security-group --group-name "$NAME-sg-$(rand 2)" --description 'Tomato backend' --vpc-id "$VPC" --query GroupId --output text)"
  aws_ ec2 authorize-security-group-ingress --group-id "$SG_ID" --ip-permissions \
    "IpProtocol=tcp,FromPort=80,ToPort=80,IpRanges=[{CidrIp=0.0.0.0/0}]" \
    "IpProtocol=tcp,FromPort=443,ToPort=443,IpRanges=[{CidrIp=0.0.0.0/0}]" \
    "IpProtocol=tcp,FromPort=5432,ToPort=5432,IpRanges=[{CidrIp=$OPERATOR_IP/32,Description=operator-tests}]" \
    "IpProtocol=tcp,FromPort=6380,ToPort=6380,IpRanges=[{CidrIp=$OPERATOR_IP/32,Description=operator-tests}]" >/dev/null
fi
if [ -z "${EIP_ALLOC:-}" ]; then
  save EIP_ALLOC "$(aws_ ec2 allocate-address --domain vpc --tag-specifications "ResourceType=elastic-ip,Tags=[{Key=Name,Value=$NAME}]" --query AllocationId --output text)"
fi
save PUBLIC_IP "$(aws_ ec2 describe-addresses --allocation-ids "$EIP_ALLOC" --query 'Addresses[0].PublicIp' --output text)"

# ---- instance ----
AMI=$(aws_ ec2 describe-images --owners 099720109477 \
  --filters 'Name=name,Values=ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-amd64-server-*' 'Name=state,Values=available' \
  --query 'sort_by(Images,&CreationDate)[-1].ImageId' --output text)
UD=$(mktemp)
sed -e "s|__PG_PASSWORD__|$PG_PASSWORD|; s|__REDIS_PASSWORD__|$REDIS_PASSWORD|; s|__JWT_SECRET__|$JWT_SECRET|" \
    -e "s|__ADMIN_EMAIL__|$ADMIN_EMAIL|; s|__ADMIN_PASSWORD__|$ADMIN_PASSWORD|" \
    -e "s|__SOURCE_URL__|${SOURCE_URL//&/\\&}|" deploy/user-data.sh > "$UD"
UD_ARG=$(native "$UD")
IID=$(aws_ ec2 run-instances --image-id "$AMI" --instance-type "$TYPE" \
  --security-group-ids "$SG_ID" --user-data "file://$UD_ARG" \
  --block-device-mappings 'DeviceName=/dev/sda1,Ebs={VolumeSize=20,VolumeType=gp3,DeleteOnTermination=true}' \
  --metadata-options HttpTokens=required,HttpEndpoint=enabled \
  --tag-specifications "ResourceType=instance,Tags=[{Key=Name,Value=$NAME}]" \
  --query 'Instances[0].InstanceId' --output text)
save INSTANCE_ID "$IID"
rm -f "$UD"
echo "launched $INSTANCE_ID; waiting for it to run"
aws_ ec2 wait instance-running --instance-ids "$INSTANCE_ID"
aws_ ec2 associate-address --instance-id "$INSTANCE_ID" --allocation-id "$EIP_ALLOC" >/dev/null
echo "URL: https://${PUBLIC_IP//./-}.sslip.io  (http://$PUBLIC_IP also works); first boot takes ~3-5 min"
