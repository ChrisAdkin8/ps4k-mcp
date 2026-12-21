/** Wire-shaped fixtures shared by the behaviour tests. */

export const PROD = '6f1c2d9e-3a41-4b7f-9c0e-2d4b8a71e5f3';
export const DEV = '0b7c8d9e-1111-4b7f-9c0e-2d4b8a71e5f3';

export const CLUSTERS = [
    { id: '1', uid: PROD, name: 'prod-us-east-1', cloud: 'aws', region: 'us-east-1', createdAt: '2025-01-01T00:00:00Z', lastTransmittedAt: '2026-12-21T10:00:00Z' },
    { id: '2', uid: DEV, name: 'dev', cloud: 'gcp', region: null, createdAt: '2025-02-01T00:00:00Z', lastTransmittedAt: '2026-12-21T09:00:00Z' },
];

interface WorkloadSpec {
    readonly namespace: string;
    readonly name: string;
    readonly type?: string;
    readonly cost?: number;
    readonly wasted?: number;
    readonly savings?: number;
    readonly increase?: number;
    readonly indicators?: readonly (readonly [name: string, type: string, severity: number])[];
    readonly automation?: string;
    readonly policy?: string;
    readonly labels?: Readonly<Record<string, string>>;
    readonly replicas?: number;
    readonly cpu?: readonly [now: number, rec: number];
    readonly mem?: readonly [now: number, rec: number];
}

/** One workload in the wire shape of GET /clusters/{cluster_uid}/workloads. */
export function workload(spec: WorkloadSpec): Record<string, unknown> {
    const type = spec.type ?? 'Deployment';
    const [cpuNow, cpuRec] = spec.cpu ?? [0.5, 0.5];
    const [memNow, memRec] = spec.mem ?? [512, 512];
    const indicators = (spec.indicators ?? []).map(([name, kind, severityLevel]) => ({ name, type: kind, severityLevel }));
    return {
        id: `${spec.namespace}-${type}-${spec.name}`,
        name: spec.name,
        type,
        namespace: spec.namespace,
        firstSeen: '2026-11-01T00:00:00Z',
        lastSeen: '2026-12-21T10:00:00Z',
        runningMinutes: 43_200,
        replicasCounts: { avgCount: spec.replicas ?? 2, maxCount: (spec.replicas ?? 2) + 1 },
        resilienceLevel: 'medium',
        optimizationPolicy: spec.policy ?? 'balanced',
        optimizationPolicyTimeWindow: 'policyDefault',
        cpuOptimizationPolicy: '',
        memoryOptimizationPolicy: '',
        memoryRequestEqualsLimit: false,
        muteStatus: { isMuted: false, expires: null },
        automationStatus: spec.automation ?? 'NotEnabled',
        costAnalysis: {
            past30Days: { totalCost: spec.cost ?? 100, wastedCost: spec.wasted ?? 10, costPerHour: (spec.cost ?? 100) / 720 },
            pastPeriod: { totalCost: spec.cost ?? 100, wastedCost: spec.wasted ?? 10, costPerHour: (spec.cost ?? 100) / 720 },
            next30Days: { costIncrease: spec.increase ?? 0, potentialSavings: spec.savings ?? 5 },
            nextPeriod: { costIncrease: spec.increase ?? 0, potentialSavings: spec.savings ?? 5 },
        },
        workloadLabels: spec.labels ?? {},
        indicators,
        containers: [
            {
                name: 'app',
                runningMinutes: 43_200,
                indicators,
                resources: {
                    current: { cpuRequestCores: cpuNow, cpuLimitCores: 1, memoryRequestMiB: memNow, memoryLimitMiB: memNow },
                    recommended: { cpuRequestCores: cpuRec, cpuLimitCores: 1, memoryRequestMiB: memRec, memoryLimitMiB: memRec },
                },
                usage: { cpuCores: { p90: 0.31, p95: 0.4, p100: 0.9 }, memoryMiB: { p90: 300, p95: 320, p100: 410 } },
            },
        ],
    };
}

export const WORKLOADS = [
    workload({
        namespace: 'payments',
        name: 'checkout-api',
        cost: 2210.4,
        wasted: 1304.2,
        savings: 1190,
        replicas: 6,
        indicators: [
            ['CpuThrottling', 'risk', 2],
            ['OverProvisionedMemRequest', 'waste', 3],
        ],
        labels: { app: 'checkout-api', team: 'payments' },
        cpu: [0.5, 0.9],
        mem: [4096, 1280],
    }),
    workload({
        namespace: 'payments',
        name: 'ledger-db',
        type: 'StatefulSet',
        cost: 3904.75,
        wasted: 911.6,
        savings: 640.2,
        replicas: 3,
        indicators: [['OverProvisionedCpuRequest', 'waste', 2]],
        automation: 'Active',
        policy: 'extraHeadroom',
        labels: { team: 'payments' },
    }),
    workload({ namespace: 'payments', name: 'fraud-worker', cost: 150, wasted: 12, savings: 8, indicators: [['OOM', 'risk', 3]], labels: { team: 'risk' } }),
    workload({ namespace: 'platform', name: 'ingress', type: 'DaemonSet', cost: 800, wasted: 400, savings: 350, increase: 20, labels: { team: 'platform' } }),
    workload({ namespace: 'platform', name: 'metrics', cost: 300, wasted: 0, savings: 0, indicators: [['CpuThrottling', 'risk', 1]] }),
    {
        ...workload({ namespace: 'EphemeralPods', name: 'Collapsed Ephemeral Pods', type: '-', cost: 5000, wasted: 4000, savings: 0 }),
        optimizationPolicy: '',
        resilienceLevel: '',
    },
    { name: 'broken-without-id', namespace: 'payments' },
];
