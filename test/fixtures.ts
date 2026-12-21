/** Wire-shaped fixtures shared by the behaviour tests. */

export const PROD = '6f1c2d9e-3a41-4b7f-9c0e-2d4b8a71e5f3';
export const DEV = '0b7c8d9e-1111-4b7f-9c0e-2d4b8a71e5f3';

export const CLUSTERS = [
    { id: '1', uid: PROD, name: 'prod-us-east-1', cloud: 'aws', region: 'us-east-1', createdAt: '2025-01-01T00:00:00Z', lastTransmittedAt: '2026-12-21T10:00:00Z' },
    { id: '2', uid: DEV, name: 'dev', cloud: 'gcp', region: null, createdAt: '2025-02-01T00:00:00Z', lastTransmittedAt: '2026-12-21T09:00:00Z' },
];
