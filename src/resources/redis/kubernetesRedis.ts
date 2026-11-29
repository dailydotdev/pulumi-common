import * as k8s from '@pulumi/kubernetes';
import * as pulumi from '@pulumi/pulumi';

import { urnPrefix } from '../../constants';
import { charts } from '../../kubernetes';
import {
  type CommonK8sRedisArgs,
  configureConfiguration,
  configurePersistence,
  configurePriorityClass,
  configureResources,
  configureSidecarResources,
  defaultImage,
  podSafeToEvictAnnotations,
  safeToEvictAnnotations,
} from './common';

export type K8sRedisArgs = CommonK8sRedisArgs & {
  architecture?: pulumi.Input<'standalone' | 'replication'>;
};

export class KubernetesRedis extends pulumi.ComponentResource {
  constructor(
    name: string,
    args: K8sRedisArgs,
    resourceOptions?: pulumi.CustomResourceOptions,
  ) {
    super(`${urnPrefix}:KubernetesRedis`, name, args, resourceOptions);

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
      priorityClassName: configurePriorityClass(args),
    };

    new k8s.helm.v3.Release(
      name,
      {
        ...charts['redis'],
        namespace: args.namespace,
        createNamespace: false,
        atomic: true,
        timeout: args.timeout,
        allowNullValues: true,
        values: {
          fullnameOverride: name,
          commonConfiguration: configureConfiguration({
            modules: args.modules,
            configuration: args.configuration,
            memorySizeGb: args.memorySizeGb,
          }),
          commonAnnotations: safeToEvictAnnotations(args.safeToEvict),
          commonLabels: {
            'app.kubernetes.io/instance': name,
          },
          image: pulumi.all([args.image]).apply(([image]) => ({
            repository: image?.repository || defaultImage.repository,
            tag: image?.tag || defaultImage.tag,
          })),
          metrics: pulumi.all([args.metrics]).apply(([metrics]) => ({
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

          // Values specific to master-slave setup
          architecture: args.architecture || 'replication',
          auth: {
            enabled: !!args.authKey,
            password: args.authKey,
          },
          master: pulumi
            .all([args.affinity, args.tolerations])
            .apply(([affinity, tolerations]) => ({
              ...redisInstance,
              affinity: affinity?.master,
              tolerations: tolerations?.master,
            })),
          replica: pulumi
            .all([args.affinity, args.tolerations, args.architecture])
            .apply(([affinity, tolerations, architecture]) => {
              if (architecture === 'standalone') {
                return undefined;
              }

              return {
                ...redisInstance,
                replicaCount: args.replicas || 3,
                affinity: affinity?.replicas,
                tolerations: tolerations?.replicas,
              };
            }),
        },
      },
      resourceOptions,
    );
  }
}
