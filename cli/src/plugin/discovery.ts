import { describeService, type PluginDefinition, type ServiceDescription } from "@compforge/doctor-plugin";
import { selectPlugin, pluginInstallRoot, type PluginSelection } from "./loader";

export interface PluginSummary extends Pick<PluginDefinition, "id" | "version" | "description"> {
  source: "injected" | "installed";
  selectedBy: PluginSelection["selectedBy"];
  services: ServiceDescription[];
}

/**
 * @spec 发现与 Command 使用相同的 Plugin 优先级：profile 选定产品，否则采用发行默认或唯一可用产品。
 * 这里只投影 Catalog 声明，不执行 capability、配置校验或目标访问；不代表现场 Service 健康或可达。
 */
export async function listPlugins(
  injected?: PluginDefinition,
  installRoot = pluginInstallRoot(),
  requested?: string, defaultRef?: string,
): Promise<PluginSummary[]> {
  const selection = await selectPlugin(injected, requested, defaultRef, installRoot);
  if (!selection) return [];
  const { plugin, source, selectedBy } = selection;
  return [{
    id: plugin.id,
    version: plugin.version,
    description: plugin.description,
    // 注入也可能来自调用方的动态加载，不能推断它一定是内嵌代码。
    source, selectedBy,
    services: plugin.services.services.map(describeService),
  }];
}
