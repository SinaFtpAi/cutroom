import type { NodeParamsContext } from './node-params-context.js';
import { inputNodeParams } from './node-params-input.js';
import { lookNodeParams } from './node-params-look.js';
import { outputNodeParams } from './node-params-output.js';
import { prepareNodeParams } from './node-params-shared.js';

/**
 * Builds the params of one node from the edit and the resolved preset:
 * every preset value the kind needs, in frame space where it is a time,
 * and every edit path resolved against the edit folder. Params are
 * plain JSON data, ready for canonical cache keys. This switch runs
 * long because each planned kind declares its v0 params in exactly one
 * place here, next to the port table that wires it.
 *
 * @param kind - Node kind.
 * @param context - Everything a params builder reads.
 * @returns The node's params.
 */
export function nodeParams(kind: string, context: NodeParamsContext): Record<string, unknown> {
  const prepared = prepareNodeParams(context);
  return (
    inputNodeParams(kind, prepared) ??
    lookNodeParams(kind, prepared) ??
    outputNodeParams(kind, prepared) ?? { rate: prepared.rateParam }
  );
}
