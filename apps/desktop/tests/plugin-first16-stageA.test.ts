// 阶段 A 测试装载器：仓库 vitest.config.ts 的 include 只覆盖 tests/**，
// 用本文件 import src/lib/__tests__/ 下的阶段 A 用例，确保 npm test / CI 真跑。
// 不修改 vitest.config.ts，不触碰任何已有测试文件。
import "../src/lib/__tests__/pluginArtifact.test";
import "../src/lib/__tests__/pluginPresets.test";
import "../src/lib/__tests__/hostScript.test";
