/** Wire-shaped fixtures shared by the behaviour tests. */

export const PROD = 'stable-us-1-simulator';
export const DEV = '0b7c8d9e-1111-4b7f-9c0e-2d4b8a71e5f3';

export const CLUSTERS = [
    {
        id: '1',
        uid: PROD,
        name: 'prod-us-east-1',
        cloud: 'aws',
        region: 'us-east-1',
        createdAt: '2025-01-01T00:00:00Z',
        lastTransmittedAt: '2026-12-21T10:00:00Z',
    },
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
    /** As PerfectScale stores them: Kubernetes label `app.kubernetes.io/name` is the key `label_app_kubernetes_io_name`. */
    readonly labels?: Readonly<Record<string, string>>;
    readonly replicas?: number;
    readonly cpu?: readonly [now: number, rec: number];
    readonly mem?: readonly [now: number, rec: number];
    /** The 2024 spec's form: an object keyed by container name, whose entries carry no `name`. */
    readonly containersByName?: boolean;
}

/** One workload in the wire shape of GET /clusters/{cluster_uid}/workloads. */
export function workload(spec: WorkloadSpec): Record<string, unknown> {
    const type = spec.type ?? 'Deployment';
    const [cpuNow, cpuRec] = spec.cpu ?? [0.5, 0.5];
    const [memNow, memRec] = spec.mem ?? [512, 512];
    const indicators = (spec.indicators ?? []).map(([name, kind, severityLevel]) => ({ name, type: kind, severityLevel }));
    const container = {
        runningMinutes: 43_200,
        indicators,
        resources: {
            current: { cpuRequestCores: cpuNow, cpuLimitCores: 1, memoryRequestMiB: memNow, memoryLimitMiB: memNow },
            recommended: { cpuRequestCores: cpuRec, cpuLimitCores: 1, memoryRequestMiB: memRec, memoryLimitMiB: memRec },
        },
        usage: { cpuCores: { p90: 0.31, p95: 0.4, p100: 0.9 }, memoryMiB: { p90: 300, p95: 320, p100: 410 } },
    };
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
        containers: spec.containersByName === true ? { app: container } : [{ name: 'app', ...container }],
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
        labels: { label_app: 'checkout-api', label_team: 'payments' },
        cpu: [0.5, 0.9],
        mem: [4096, 1280],
        containersByName: true,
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
        labels: { label_team: 'payments' },
    }),
    workload({
        namespace: 'payments',
        name: 'fraud-worker',
        cost: 150,
        wasted: 12,
        savings: 8,
        indicators: [['OOM', 'risk', 3]],
        labels: { label_team: 'risk' },
    }),
    workload({
        namespace: 'platform',
        name: 'ingress',
        type: 'DaemonSet',
        cost: 800,
        wasted: 400,
        savings: 350,
        increase: 20,
        labels: { label_team: 'platform', label_app_kubernetes_io_name: 'ingress' },
    }),
    workload({ namespace: 'platform', name: 'metrics', cost: 300, wasted: 0, savings: 0, indicators: [['CpuThrottling', 'risk', 1]] }),
    {
        ...workload({ namespace: 'EphemeralPods', name: 'Collapsed Ephemeral Pods', type: '-', cost: 5000, wasted: 4000, savings: 0 }),
        optimizationPolicy: '',
        resilienceLevel: '',
    },
    { name: 'broken-without-id', namespace: 'payments' },
];

const usd = (amount: string) => ({ amount, currency: 'USD' });

/** One node group in the wire shape of the InfraFit endpoints. */
export function nodeGroup(id: string, kind: 'standard' | 'karpenter' = 'standard'): Record<string, unknown> {
    const stats = (unit: string, avg: number, used: number) => ({
        requested: {
            [`min${unit}`]: 0,
            [`max${unit}`]: avg * 2,
            [`avg${unit}`]: avg,
            [`p80${unit}`]: avg,
            [`p95${unit}`]: avg,
            [`p99${unit}`]: avg,
            [`p999${unit}`]: avg,
        },
        used: {
            [`min${unit}`]: 0,
            [`max${unit}`]: used * 2,
            [`avg${unit}`]: used,
            [`p80${unit}`]: used,
            [`p95${unit}`]: used,
            [`p99${unit}`]: used,
            [`p999${unit}`]: used,
        },
    });
    return {
        id,
        architectures: ['amd64'],
        reservations: ['on_demand'],
        autoscalerType: kind === 'karpenter' ? 'karpenter' : 'cluster_autoscaler',
        nodes: { min: 2, max: 6, avg: 3.456 },
        runningMinutes: 43_200,
        pods: { capacity: 110, allocatable: 100, avgCount: 40 },
        cost: { hourly: usd('1.20'), timeframe: usd('864.00'), idle: { total: usd('300.50'), cpu: usd('200.00'), gpu: null, mem: usd('100.50') } },
        cpu: { ...stats('Cores', 12, 4.25), idleCores: 7.75 },
        mem: { ...stats('MiB', 32768, 20000), idleMiB: 12768 },
        gpu: null,
        seen: { first: '2026-01-01T00:00:00Z', last: '2026-12-21T10:00:00Z' },
        labels: { pool: id, description: 'y'.repeat(400) },
        nodeTypes: [{ instanceType: 'm5.2xlarge', count: 3 }],
        recommendations:
            kind === 'karpenter'
                ? {
                      type: 'karpenter',
                      hasChanges: true,
                      currentConfig: { spec: { limits: { cpu: '100' } } },
                      recommendedConfig: { spec: { limits: { cpu: '60' } } },
                      changes: [
                          {
                              id: 'c1',
                              title: 'Allow spot capacity',
                              path: '/spec/requirements',
                              operation: 'add',
                              currentValue: null,
                              recommendedValue: 'spot',
                              rationale: 'cheaper',
                          },
                      ],
                  }
                : {
                      type: 'standard',
                      hasChanges: true,
                      nodeTypes: [
                          {
                              id: 't1',
                              instanceType: 'm6g.xlarge',
                              instanceFamily: 'm6g',
                              hourlyCost: usd('0.62'),
                              estimatedSavings: usd('410.40'),
                              estimatedSavingsPct: 47.5,
                              nodeCount: 4,
                          },
                      ],
                  },
    };
}
