import { helm } from '@pulumi/kubernetes';
import {
  all,
  ComponentResource,
  type CustomResourceOptions,
  type Input,
} from '@pulumi/pulumi';

import { urnPrefix } from '../../constants';
import { getSpotSettings, type Spot } from '../../k8s';
import { charts, type Image, type Resources } from '../../kubernetes';
import {
  type CommonK8sRedisArgs,
  configureConfiguration,
  configurePersistence,
  configurePriorityClass,
  configureResources,
  configureSidecarResources,
  podSafeToEvictAnnotations,
  safeToEvictAnnotations,
} from './common';
import {
  type K8sRedisSentinelMonitorArgs,
  KubernetesSentinelMonitor,
} from './kubernetesSentinelMonitor';

export type ProbeConfig = Input<{
  enabled?: Input<boolean>;
  initialDelaySeconds?: Input<number>;
  periodSeconds?: Input<number>;
  timeoutSeconds?: Input<number>;
  failureThreshold?: Input<number>;
  successThreshold?: Input<number>;
}>;

export type K8sRedisSentinelArgs = CommonK8sRedisArgs & {
  spot?: Spot;
  /**
   * How strictly the Redis pods keep to separate nodes (the chart's
   * `podAntiAffinityPreset`). `soft`, the chart default, lets two pods share a
   * node when the scheduler finds it easier; losing that node then takes two
   * of the three Sentinels with it, so the survivors have no quorum and
   * cannot fail over. `hard` never puts two pods of the set on one node, at
   * the cost of a pod staying Pending until a free node exists.
   *
   * Only applies without spot: a spot node affinity replaces the preset.
   */
  podAntiAffinity?: 'soft' | 'hard';
  /**
   * Seconds a restarted pod must stay Ready before the StatefulSet restarts
   * the next one (the chart's `replica.minReadySeconds`). The Bitnami pods
   * report Ready before a replica has finished its full resync from the
   * primary, so without a wait a roll can restart the primary while neither
   * replica holds a full copy, and Sentinel then has no replica to promote.
   * Set it above the time a full resync takes.
   */
  minReadySeconds?: number;
  /**
   * How long Pulumi waits for the chart's resources (the StatefulSet roll)
   * before failing the update, via the `pulumi.com/timeoutSeconds`
   * annotation. The provider default is 10 minutes, which a roll with
   * `minReadySeconds` outlasts.
   */
  rolloutTimeoutSeconds?: number;
  probes?: {
    startup?: ProbeConfig;
    liveness?: ProbeConfig;
    readiness?: ProbeConfig;
  };
  monitor?: {
    enabled?: boolean;
    image?: K8sRedisSentinelMonitorArgs['image'];
    resources?: K8sRedisSentinelMonitorArgs['resources'];
  };
  sentinel?: {
    image?: Input<Image>;
    resources?: Input<Partial<Resources>>;
  };
};

export class KubernetesSentinel extends ComponentResource {
  public chart: helm.v4.Chart;

  constructor(
    name: string,
    args: K8sRedisSentinelArgs,
    resourceOptions?: CustomResourceOptions,
  ) {
    super(`${urnPrefix}:KubernetesSentinel`, name, {}, resourceOptions);

    const commonLabels = {
      'app.kubernetes.io/instance': name,
    };

    const redisInstance = {
      // Pod-level: this is the annotation the autoscaler actually reads.
      ...podSafeToEvictAnnotations(args),
      disableCommands: args.disableCommands ?? [],
      persistence: configurePersistence({
        memorySizeGb: args.memorySizeGb,
        storageSizeGb: args.storageSizeGb,
        persistence: args.persistence,
      }),
      resources: configureResources({
        isAdhocEnv: args.isAdhocEnv,
        memorySizeGb: args.memorySizeGb,
        cpuSize: args.cpuSize,
      }),
      resourcesPreset: args.isAdhocEnv ? 'none' : undefined,
      priorityClassName: configurePriorityClass(args),
    };

    const startupProbeArg = args.probes?.startup;
    const livenessProbeArg = args.probes?.liveness;
    const readinessProbeArg = args.probes?.readiness;

    this.chart = new helm.v4.Chart(
      name,
      {
        ...charts['redis-sentinel'],
        namespace: args.namespace,
        values: {
          global: {
            security: {
              allowInsecureImages: true,
            },
          },
          fullnameOverride: name,
          commonConfiguration: configureConfiguration({
            modules: args.modules,
            configuration: args.configuration,
            maxMemoryPercentage: args.maxMemoryPercentage,
            memorySizeGb: args.memorySizeGb,
          }),
          commonAnnotations: {
            ...safeToEvictAnnotations(args.safeToEvict),
            ...(args.rolloutTimeoutSeconds !== undefined && {
              'pulumi.com/timeoutSeconds': `${args.rolloutTimeoutSeconds}`,
            }),
          },
          commonLabels: commonLabels,

          metrics: all([args.metrics]).apply(([metrics]) => ({
            ...metrics,
            image: {
              repository:
                metrics?.image?.repository ??
                'daily-ops/bitnami-redis-exporter',
              registry: metrics?.image?.registry ?? 'gcr.io',
              tag: metrics?.image?.tag ?? '1.76.0-debian-12-r0',
            },
            enabled: metrics?.enabled ?? true,
            resources: configureSidecarResources(metrics?.resources),
          })),
          sentinel: {
            enabled: true,
            automateClusterRecovery: true,
            downAfterMilliseconds: 2000,
            image: all([args.sentinel?.image]).apply(([image]) => ({
              repository:
                image?.repository ?? 'daily-ops/bitnami-redis-sentinel',
              registry: image?.registry ?? 'gcr.io',
              tag: image?.tag ?? '7.2.5-debian-12-r5',
            })),
            resources: configureSidecarResources(args.sentinel?.resources),
            // In sentinel mode the deployed StatefulSet is rendered from the
            // chart's sentinel template, so this is the value that sets the pod
            // grace period. The chart also derives its graceful failover /
            // CLIENT PAUSE timing from it, so setting the value (rather than
            // patching the pod) keeps shutdown behaviour consistent.
            ...(args.terminationGracePeriodSeconds !== undefined && {
              terminationGracePeriodSeconds: args.terminationGracePeriodSeconds,
            }),
          },
          image: all([args.image]).apply(([image]) => ({
            repository: image?.repository ?? 'daily-ops/bitnami-redis',
            registry: image?.registry ?? 'gcr.io',
            tag: image?.tag ?? '7.2.5-debian-12-r6',
          })),
          auth: {
            enabled: !!args.authKey,
            password: args.authKey,
          },
          replica: all([
            args.spot,
            args.isAdhocEnv,
            startupProbeArg,
            livenessProbeArg,
            readinessProbeArg,
          ]).apply(
            ([
              spot,
              isAdhocEnv,
              startupProbe,
              livenessProbe,
              readinessProbe,
            ]) => {
              const { tolerations, affinity } = getSpotSettings(
                spot,
                isAdhocEnv,
              );
              return {
                ...redisInstance,
                replicaCount: args?.replicas,
                ...(args.minReadySeconds !== undefined && {
                  minReadySeconds: args.minReadySeconds,
                }),
                tolerations,
                affinity,
                ...(args.podAntiAffinity && {
                  podAntiAffinityPreset: args.podAntiAffinity,
                }),
                ...(startupProbe && { startupProbe }),
                ...(livenessProbe && { livenessProbe }),
                ...(readinessProbe && { readinessProbe }),
                topologySpreadConstraints: [
                  {
                    maxSkew: 1,
                    topologyKey: 'kubernetes.io/hostname',
                    whenUnsatisfiable: 'ScheduleAnyway',
                    labelSelector: {
                      matchLabels: commonLabels,
                    },
                  },
                ],
              };
            },
          ),
        },
      },
      resourceOptions,
    );

    if (args.monitor?.enabled) {
      if (!args.authKey) {
        throw new Error(
          'authKey is required when monitor is enabled for KubernetesSentinel',
        );
      }
      new KubernetesSentinelMonitor(
        `${name}-monitor`,
        {
          isAdhocEnv: args.isAdhocEnv,
          namespace: args.namespace,
          image: args.monitor.image,
          resources: args.monitor.resources,
          sentinel: {
            name: name,
            namespace: args.namespace,
            authKey: args.authKey,
          },
        },
        {
          ...resourceOptions,
          parent: this,
          dependsOn: this.chart,
        },
      );
    }
  }
}
