#!/bin/bash
# EC2 user-data (Ubuntu 24.04). Placeholders __X__ are filled in by deploy/aws-deploy.sh.
# Installs Docker, then a systemd timer that pulls the source tarball every 30 s and
# redeploys `docker compose` whenever its checksum changes.
set -euxo pipefail
exec > >(tee -a /var/log/tomato-bootstrap.log /dev/ttyS0) 2>&1

mkdir -p /opt/tomato
cat > /opt/tomato/secrets.env <<'EOF'
PG_PASSWORD=__PG_PASSWORD__
REDIS_PASSWORD=__REDIS_PASSWORD__
JWT_SECRET=__JWT_SECRET__
ADMIN_EMAIL=__ADMIN_EMAIL__
ADMIN_PASSWORD=__ADMIN_PASSWORD__
EOF
chmod 600 /opt/tomato/secrets.env
printf '%s' '__SOURCE_URL__' > /opt/tomato/source_url

# 2 GB swap so image builds never OOM on a small instance.
if [ ! -f /swapfile ]; then
  fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
  echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

export DEBIAN_FRONTEND=noninteractive
apt-get update -y
apt-get install -y docker.io docker-compose-v2 docker-buildx curl
systemctl enable --now docker

cat > /opt/tomato/refresh.sh <<'EOF'
#!/bin/bash
# Pull the source tarball; redeploy if it changed (or if FORCE=1 / nothing is running).
set -uo pipefail
exec >> /var/log/tomato-refresh.log 2>&1
cd /opt/tomato
curl -fsS --max-time 60 "$(cat source_url)" -o src.tgz.new || { echo "$(date -Is) download failed"; exit 0; }
NEW=$(sha256sum src.tgz.new | cut -d' ' -f1)
OLD=$(cat deployed.sha 2>/dev/null || true)
RUNNING=$(docker ps -q --filter label=com.docker.compose.project=tomato | wc -l)
TOKEN=$(curl -fsS -X PUT http://169.254.169.254/latest/api/token -H 'X-aws-ec2-metadata-token-ttl-seconds: 300')
IP=$(curl -fsS -H "X-aws-ec2-metadata-token: $TOKEN" http://169.254.169.254/latest/meta-data/public-ipv4)
SAME_DOMAIN=$(grep -qx "DOMAIN=${IP//./-}.sslip.io" run.env 2>/dev/null && echo 1 || echo 0)
if [ "$NEW" = "$OLD" ] && [ "${FORCE:-0}" != 1 ] && [ "$RUNNING" -ge 5 ] && [ "$SAME_DOMAIN" = 1 ]; then rm -f src.tgz.new; exit 0; fi
echo "$(date -Is) deploying $NEW for $IP"
rm -rf app.new && mkdir app.new && tar xzf src.tgz.new -C app.new && rm -rf app && mv app.new app && mv src.tgz.new src.tgz
{ cat secrets.env; echo "DOMAIN=${IP//./-}.sslip.io"; } > run.env
cd app
if docker compose -p tomato -f deploy/compose.prod.yml --env-file /opt/tomato/run.env --project-directory . up -d --build --remove-orphans; then
  echo "$NEW" > /opt/tomato/deployed.sha
  echo "$(date -Is) deployed OK"
else
  echo "$(date -Is) deploy FAILED"
fi
docker compose -p tomato -f deploy/compose.prod.yml --env-file /opt/tomato/run.env --project-directory . ps
sleep 15
docker compose -p tomato -f deploy/compose.prod.yml --env-file /opt/tomato/run.env --project-directory . logs --tail 40 app caddy
EOF
chmod +x /opt/tomato/refresh.sh

cat > /etc/systemd/system/tomato-refresh.service <<'EOF'
[Unit]
Description=Pull and redeploy the Tomato stack
After=docker.service network-online.target
Wants=network-online.target
[Service]
Type=oneshot
ExecStart=/opt/tomato/refresh.sh
# Mirror the latest deploy log to the serial console (readable via ec2 get-console-output).
ExecStartPost=/bin/bash -c 'tail -n 60 /var/log/tomato-refresh.log > /dev/ttyS0 || true'
EOF
cat > /etc/systemd/system/tomato-refresh.timer <<'EOF'
[Unit]
Description=Poll for new Tomato source every 30 s
[Timer]
OnBootSec=10
OnUnitActiveSec=30
AccuracySec=5
[Install]
WantedBy=timers.target
EOF
systemctl daemon-reload
FORCE=1 /opt/tomato/refresh.sh || true
tail -n 80 /var/log/tomato-refresh.log
systemctl enable --now tomato-refresh.timer
echo "BOOTSTRAP DONE"
