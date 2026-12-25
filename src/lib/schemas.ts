// Shared OpenAPI / JSON-schema fragments.
export const errorSchema = {
  type: 'object',
  properties: {
    error: { type: 'object', properties: { code: { type: 'string' }, message: { type: 'string' }, details: {} }, required: ['code', 'message'] },
    request_id: { type: 'string' },
  },
};

export const latLng = {
  type: 'object',
  required: ['lat', 'lng'],
  properties: { lat: { type: 'number', minimum: -90, maximum: 90 }, lng: { type: 'number', minimum: -180, maximum: 180 } },
};

export const uuidParam = (name: string) => ({ type: 'string', format: 'uuid', description: `${name} id` });

export const orderSchema = {
  type: 'object',
  additionalProperties: true,
  properties: {
    id: { type: 'string', format: 'uuid' },
    status: { type: 'string', enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] },
    total: { type: 'number' },
    currency: { type: 'string' },
    payment_status: { type: 'string', enum: ['PENDING', 'PAID', 'FAILED'] },
    customer_id: { type: 'string' }, restaurant_id: { type: 'string' }, rider_id: { type: 'string', nullable: true },
    items: { type: 'array', items: { type: 'object', additionalProperties: true } },
    pickup: latLng, dropoff: latLng,
    promised_at: { type: 'string' }, created_at: { type: 'string' }, updated_at: { type: 'string' },
    timestamps: { type: 'object', additionalProperties: true },
    tracking: { type: 'object', additionalProperties: true },
    timeline: { type: 'array', items: { type: 'object', additionalProperties: true } },
  },
};

export const errResponses = (...codes: number[]) =>
  Object.fromEntries(codes.map((c) => [c, { description: 'Error', ...errorSchema }]));
