const fs = require('fs');
const path = require('path');
const cron = require('node-cron');
const { GameClient } = require('../render-backend/lib/gameClient');

const CONFIG_PATH = path.resolve(__dirname, 'config.json');
const activeTasks = new Map();
const runningLocks = new Set();

function loadConfig() {
  const raw = fs.readFileSync(CONFIG_PATH, 'utf-8');
  return JSON.parse(raw);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeCron(task) {
  if (task.runType === 'daily' && task.runTime) {
    const [hour, minute] = task.runTime.split(':').map((v) => parseInt(v, 10));
    if (!Number.isNaN(hour) && !Number.isNaN(minute)) {
      return `${minute} ${hour} * * *`;
    }
  }
  return task.cronExpression || '';
}

async function runSingleAction(client, action, ctx) {
  const { accountName, accountSettings, batchSettings } = ctx;
  const delay = accountSettings.commandDelay || batchSettings.commandDelay || 500;

  // 兼容 render-backend/lib/gameClient.js 已封装的协议方法或通用指令发送
  switch (action) {
    case 'startBatch':
      if (typeof client.runDailyBatch === 'function') {
        await client.runDailyBatch(accountSettings, batchSettings);
      } else {
        for (const sub of ['batchclubsign', 'batchlingguanzi', 'batchGenieSweep', 'batcharenafight', 'store_purchase']) {
          await runSingleAction(client, sub, ctx);
          await sleep(delay);
        }
      }
      break;
    case 'batchlingguanzi':
    case 'resetBottles':
      if (typeof client.claimAndResetBottles === 'function') {
        await client.claimAndResetBottles();
      } else if (typeof client.sendCmd === 'function') {
        await client.sendCmd('bottle_claim', {});
      }
      break;
    case 'batchclubsign':
      if (typeof client.clubSign === 'function') {
        await client.clubSign();
      } else if (typeof client.sendCmd === 'function') {
        await client.sendCmd('legion_signin', {});
      }
      break;
    case 'batchGenieSweep':
      if (typeof client.genieSweep === 'function') {
        await client.genieSweep();
      }
      break;
    case 'batcharenafight':
      if (typeof client.arenaFight === 'function') {
        await client.arenaFight(accountSettings);
      }
      break;
    case 'batchCampChallenge':
      if (typeof client.campChallenge === 'function') {
        await client.campChallenge();
      }
      break;
    case 'store_syncpurchaseconfig':
    case 'store_purchase':
      if (typeof client.blackMarketPurchase === 'function') {
        await client.blackMarketPurchase(batchSettings.blackMarketPurchaseList || []);
      }
      break;
    case 'claimHangUpRewards':
      if (typeof client.claimHangUp === 'function') {
        await client.claimHangUp();
      }
      break;
    case 'batchAddHangUpTime':
      if (typeof client.addHangUpTime === 'function') {
        await client.addHangUpTime();
      }
      break;
    case 'climbTower':
      if (typeof client.climbTower === 'function') {
        await client.climbTower(accountSettings);
      }
      break;
    default:
      console.log(`[${accountName}] 执行任务指令: ${action}`);
      if (typeof client.executeTask === 'function') {
        await client.executeTask(action, accountSettings, batchSettings);
      }
  }
}

async function executeScheduledTask(taskId) {
  if (runningLocks.has(taskId)) {
    console.warn(`[${new Date().toLocaleString()}] 任务 ${taskId} 上一轮尚未结束，跳过本次触发`);
    return;
  }

  runningLocks.add(taskId);
  try {
    const config = loadConfig();
    const task = (config.scheduledTasks || []).find((t) => t.id === taskId);
    if (!task || !task.enabled) return;

    const tokenMap = new Map((config.tokens || []).map((t) => [t.id, t]));
    const settingMap = new Map((config.tokenSettings || []).map((s) => [s.tokenId, s.settings || {}]));
    const batchSettings = config.batchSettings || {};
    const maxActive = batchSettings.maxActive || 2;
    const taskDelay = batchSettings.taskDelay || 500;

    console.log(`\n=== [${new Date().toLocaleString()}] 开始定时任务: ${task.name} ===`);
    const targetTokens = (task.selectedTokens || []).map((id) => tokenMap.get(id)).filter(Boolean);

    // 按 maxActive 并发队列执行，避免同时抢连报错
    for (let i = 0; i < targetTokens.length; i += maxActive) {
      const batch = targetTokens.slice(i, i + maxActive);
      await Promise.all(
        batch.map(async (tokenObj) => {
          const accountSettings = settingMap.get(tokenObj.id) || {};
          const parsedToken = typeof tokenObj.token === 'string' ? JSON.parse(tokenObj.token) : tokenObj.token;
          const client = new GameClient({
            token: parsedToken,
            wsUrl: tokenObj.wsUrl || undefined,
            name: tokenObj.name,
          });

          try {
            console.log(`[${tokenObj.name}] 正在连接服务器 (${tokenObj.server})...`);
            await client.connect();

            for (const action of task.selectedTasks || []) {
              console.log(`[${tokenObj.name}] -> 执行子任务: ${action}`);
              await runSingleAction(client, action, {
                accountName: tokenObj.name,
                accountSettings,
                batchSettings,
              });
              await sleep(taskDelay);
            }
            console.log(`[${tokenObj.name}] === 任务组 [${task.name}] 执行完成 ===`);
          } catch (err) {
            console.error(`[${tokenObj.name}] 执行异常:`, err.message || err);
          } finally {
            if (typeof client.close === 'function') client.close();
          }
        })
      );
    }
  } finally {
    runningLocks.delete(taskId);
  }
}

function registerSchedules() {
  for (const job of activeTasks.values()) {
    job.stop();
  }
  activeTasks.clear();

  const config = loadConfig();
  const tasks = (config.scheduledTasks || []).filter((t) => t.enabled);

  for (const task of tasks) {
    const expr = normalizeCron(task);
    if (!cron.validate(expr)) {
      console.error(`[配置错误] 任务 "${task.name}" 的 Cron 表达式无效: ${expr}`);
      continue;
    }
    const job = cron.schedule(expr, () => executeScheduledTask(task.id));
    activeTasks.set(task.id, job);
    console.log(`[已注册定时任务] ${task.name} | Cron: "${expr}" | 包含账号数: ${task.selectedTokens.length}`);
  }
}

// 启动入口
registerSchedules();

// 监听 config.json 修改，覆盖导出配置后自动热重载定时任务
fs.watchFile(CONFIG_PATH, { interval: 3000 }, () => {
  console.log(`\n[${new Date().toLocaleString()}] 检测到 config.json 变更，重新加载定时计划...`);
  try {
    registerSchedules();
  } catch (e) {
    console.error('重载配置失败:', e.message);
  }
});

// 支持命令行传入 --now 立即触发一次测试（如: node index.js --now task_1796991915507）
if (process.argv.includes('--now')) {
  const targetId = process.argv[process.argv.indexOf('--now') + 1];
  const config = loadConfig();
  const firstEnabled = (config.scheduledTasks || []).find((t) => (targetId ? t.id === targetId : t.enabled));
  if (firstEnabled) {
    executeScheduledTask(firstEnabled.id);
  }
}