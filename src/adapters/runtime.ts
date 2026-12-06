import type { RuntimeConnector } from "./types.ts";
import { awsRuntime } from "./runtime-aws.ts";

export type RuntimeConnectorFactory = () => RuntimeConnector;
export type RuntimeConnectorFactories = Readonly<
  Record<string, RuntimeConnectorFactory>
>;

const BUILT_IN: RuntimeConnectorFactories = {
  aws: awsRuntime,
};

/**
 * Resolve the configured runtime connector. A custom registry entry can add a
 * cloud without changing engine code; an unknown selection fails closed.
 */
export function runtimeFor(
  kind: string | undefined,
  custom: RuntimeConnectorFactories = {},
): RuntimeConnector | undefined {
  if (kind === undefined) return undefined;
  const factory = Object.hasOwn(custom, kind)
    ? custom[kind]
    : Object.hasOwn(BUILT_IN, kind)
      ? BUILT_IN[kind]
      : undefined;
  if (!factory) throw new Error(`runtime connector is not registered: ${kind}`);
  return factory();
}

export { awsRuntime } from "./runtime-aws.ts";