import { traceStep } from "../command/execution-trace";
import { validateOperationResult, type OperationResult, type PluginOperation, type PluginContext } from "@compforge/doctor-plugin";

/** Invoke only with a host-created context scoped to this operation's declared access. */
export async function invokeOperation<Input, Output>(
  operation: PluginOperation<Input, Output>, context: PluginContext, input: Input,
): Promise<OperationResult<Output>> {
  context.signal.throwIfAborted();
  const attributes = {
    ...(context.target?.service && { service: context.target.service.name }),
    ...("kind" in operation && typeof operation.kind === "string" && { kind: operation.kind }),
    ...("id" in operation && typeof operation.id === "string" && { id: operation.id }),
  };
  return traceStep("plugin.invoke", attributes, async () => {
    const output = await operation.run(context, input);
    context.signal.throwIfAborted();
    validateOperationResult(output);
    return output;
  }, undefined, context.signal);
}
