// CV-69 选题闭环测试装载器：vitest.config.ts 的 include 仅 tests/**，
// 用本文件 import src/lib/topicLoop/__tests__/ 下的测试，确保 npm test / CI 真跑。
// 沿用仓库 plugin-first16-stageA.test.ts 的既有范式，不修改 vitest.config.ts。
import "../src/lib/topicLoop/__tests__/contract.test";
import "../src/lib/topicLoop/__tests__/commonGates.test";
import "../src/lib/topicLoop/__tests__/gate.test";
import "../src/lib/topicLoop/__tests__/checkpoint.test";
import "../src/lib/topicLoop/__tests__/topicDiscovery.test";
import "../src/lib/topicLoop/__tests__/viralTeardown.test";
import "../src/lib/topicLoop/__tests__/premiumVisual.test";
