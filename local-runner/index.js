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

// 安全发送单条指令（自动捕获非致命业务错误码如“已领取/体力不足”）
async function safeSend(client, accountName, label, cmd, params = {}, timeout = 8000) {
  try {
    const res = await client.sendWithPromise(cmd, params, timeout);
    console.log(`[${accountName}]   ✓ ${label} (${cmd}) 成功`);
    return res;
  } catch (err) {
    console.log(`[${accountName}]   - ${label} (${cmd}): ${err.message}`);
    return null;
  }
}

async function runSingleAction(client, action, ctx) {
  const { accountName, accountSettings, batchSettings } = ctx;
  const cmdDelay = accountSettings.commandDelay || batchSettings.commandDelay || 500;
  const actionDelay = batchSettings.actionDelay || 300;
  const battleDelay = batchSettings.battleDelay || 500;

  switch (action) {
    // 1. 完整日常批量流程
    case 'startBatch': {
      await safeSend(client, accountName, '每日签到', 'system_signinreward');
      await sleep(cmdDelay);
      await safeSend(client, accountName, '分享回调', 'system_mysharecallback', { isSkipShareCard: true, type: 3 });
      await sleep(cmdDelay);
      await safeSend(client, accountName, '好友送金币', 'friend_batch', { friendId: 0 });
      await sleep(cmdDelay);
      await safeSend(client, accountName, '免费点金', 'system_buygold', { buyNum: 1 });
      await sleep(cmdDelay);
      if (accountSettings.claimHangUp !== false) {
        await safeSend(client, accountName, '领取挂机奖励', 'system_claimhangupreward');
        await sleep(cmdDelay);
      }
      if (accountSettings.openBox !== false) {
        await safeSend(client, accountName, '开启木质宝箱x10', 'item_openbox', { itemId: 2001, number: 10 });
        await sleep(cmdDelay);
      }
      await safeSend(client, accountName, '免费招募', 'hero_recruit', { byClub: false, recruitNumber: 1, recruitType: 3 });
      await sleep(cmdDelay);
      if (accountSettings.claimEmail !== false) {
        await safeSend(client, accountName, '领取邮件附件', 'mail_claimallattachment', { category: 0 });
        await sleep(cmdDelay);
      }
      await safeSend(client, accountName, '珍宝阁免费奖励', 'collection_claimfreereward');
      await sleep(cmdDelay);
      await safeSend(client, accountName, '每日折扣礼包', 'discount_claimreward', { discountId: 1 });
      await sleep(cmdDelay);
      await safeSend(client, accountName, '领取日常积分', 'task_claimdailypoint', { taskId: 1 });
      await sleep(cmdDelay);
      await safeSend(client, accountName, '领取日常宝箱', 'task_claimdailyreward', { rewardId: 0 });
      break;
    }

    // 2. 领取盐罐
    case 'batchlingguanzi': {
      await safeSend(client, accountName, '领取盐罐', 'bottlehelper_claim');
      break;
    }

    // 3. 重置盐罐（先收后停再开）
    case 'resetBottles': {
      await safeSend(client, accountName, '领取盐罐', 'bottlehelper_claim');
      await sleep(actionDelay);
      await safeSend(client, accountName, '停止盐罐计时', 'bottlehelper_stop', { bottleType: -1 });
      await sleep(actionDelay);
      await safeSend(client, accountName, '启动盐罐计时', 'bottlehelper_start', { bottleType: -1 });
      break;
    }

    // 4. 俱乐部签到
    case 'batchclubsign': {
      await safeSend(client, accountName, '获取俱乐部信息', 'legion_getinfo');
      await sleep(actionDelay);
      await safeSend(client, accountName, '俱乐部签到', 'legion_signin');
      break;
    }

    // 5. 扫荡灯神
    case 'batchGenieSweep': {
      await safeSend(client, accountName, '购买免费扫荡券', 'genie_buysweep');
      await sleep(actionDelay);
      for (let genieId = 1; genieId <= 4; genieId++) {
        await safeSend(client, accountName, `灯神${genieId}免费扫荡`, 'genie_sweep', { genieId });
        await sleep(actionDelay);
      }
      break;
    }

    // 6. 竞技场战斗 3 次
    case 'batcharenafight': {
      const hour = new Date().getHours();
      if (hour < 6 || hour >= 22) {
        console.log(`[${accountName}]   - 当前不在竞技场开放时间 (06:00-22:00)，跳过`);
        break;
      }
      if (accountSettings.arenaFormation) {
        await safeSend(client, accountName, `切换竞技场阵容${accountSettings.arenaFormation}`, 'presetteam_saveteam', { teamId: accountSettings.arenaFormation });
        await sleep(actionDelay);
      }
      await safeSend(client, accountName, '进入竞技场', 'arena_startarea');
      await sleep(actionDelay);
      for (let i = 1; i <= 3; i++) {
        const targets = await safeSend(client, accountName, `获取竞技场对手(${i}/3)`, 'arena_getareatarget', { refresh: false });
        const list = targets?.rankList || targets?.roleList || targets?.targets || targets?.list || [];
        const targetId = list[0]?.roleId || list[0]?.id;
        if (!targetId) {
          console.log(`[${accountName}]   - 未获取到可挑战的竞技场对手，结束`);
          break;
        }
        await safeSend(client, accountName, `竞技场战斗(${i}/3)`, 'fight_startareaarena', { targetId }, 10000);
        await sleep(battleDelay);
      }
      break;
    }

    // 7. 营地挑战与领奖
    case 'batchCampChallenge': {
      await safeSend(client, accountName, '读取营地信息', 'club_getinfo');
      await sleep(actionDelay);
      for (const confId of [1, 2, 3, 4]) {
        await safeSend(client, accountName, `领取营地任务${confId}`, 'club_taskclaim', { confId });
        await sleep(actionDelay);
      }
      break;
    }

    // 8. 同步黑市采购清单
    case 'store_syncpurchaseconfig': {
      const rawList = batchSettings.blackMarketPurchaseList || [];
      if (rawList.length > 0) {
        const purchaseItemList = rawList.map((item) => ({
          itemId: Number(item.itemId),
          discount: Number(item.discount || 10),
        }));
        await safeSend(client, accountName, '同步黑市采购清单', 'store_setpurchase', {
          purchaseCnt: 1,
          purchaseItemList,
        });
      }
      break;
    }

    // 9. 黑市一键采购
    case 'store_purchase': {
      await safeSend(client, accountName, '黑市采购', 'store_purchase', { goodsId: 1 });
      break;
    }

    // 10. 领取挂机奖励
    case 'claimHangUpRewards': {
      await safeSend(client, accountName, '领取挂机奖励', 'system_claimhangupreward');
      break;
    }

    // 11. 挂机补加钟（最多4个助力槽位）
    case 'batchAddHangUpTime': {
      for (let i = 1; i <= 4; i++) {
        await safeSend(client, accountName, `挂机加钟(${i}/4)`, 'system_mysharecallback', { isSkipShareCard: true, type: 2 });
        await sleep(actionDelay);
      }
      break;
    }

    // 12. 爬塔及领奖
    case 'climbTower': {
      if (accountSettings.towerFormation) {
        await safeSend(client, accountName, `切换爬塔阵容${accountSettings.towerFormation}`, 'presetteam_saveteam', { teamId: accountSettings.towerFormation });
        await sleep(actionDelay);
      }
      await safeSend(client, accountName, '读取塔层信息', 'tower_getinfo');
      await sleep(actionDelay);
      const roleRes = await safeSend(client, accountName, '刷新角色体力', 'role_getroleinfo');
      let energy = roleRes?.role?.tower?.energy ?? 10;
      const maxSteps = Math.min(energy, 50);
      for (let i = 1; i <= maxSteps; i++) {
        try {
          await client.sendWithPromise('fight_starttower', {}, 6000);
          console.log(`[${accountName}]   ✓ 爬塔战斗第 ${i} 次成功`);
          await sleep(battleDelay);
        } catch (err) {
          if (String(err.message).includes('1500040')) {
            await safeSend(client, accountName, '领取阶段塔层奖励', 'tower_claimreward');
            await sleep(actionDelay);
            continue;
          }
          console.log(`[${accountName}]   - 爬塔结束: ${err.message}`);
          break;
        }
      }
      await safeSend(client, accountName, '领取爬塔奖励', 'tower_claimreward');
      break;
    }

    default:
      console.log(`[${accountName}]   ? 未识别的任务类型: ${action}`);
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

    for (let i = 0; i < targetTokens.length; i += maxActive) {
      const batch = targetTokens.slice(i, i + maxActive);
      await Promise.all(
        batch.map(async (tokenObj) => {
          const accountSettings = settingMap.get(tokenObj.id) || {};
          const parsedToken =
            typeof tokenObj.token === 'string' ? JSON.parse(tokenObj.token) : { ...tokenObj.token };
          parsedToken.name = tokenObj.name;

          // 关键修复：直接传入包含 roleToken/roleId/sessId/connId/isRestore 的对象
          const client = new GameClient(parsedToken, tokenObj.wsUrl || undefined);

          try {
            console.log(`[${tokenObj.name}] 正在连接服务器 (${tokenObj.server})...`);
            await client.connect(15000);

            // 初始化角色会话状态（与网页端 ensureConnection 保持一致）
            await safeSend(client, tokenObj.name, '初始化角色信息', 'role_getroleinfo', {}, 8000);
            await sleep(300);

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
            client.disconnect();
          }
        })
      );
      await sleep(1000);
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
    const job = cron.schedule(expr, () => executeScheduledTask(task.id), {
      timezone: 'Asia/Shanghai',
    });
    activeTasks.set(task.id, job);
    console.log(`[已注册定时任务] ${task.name} | Cron: "${expr}" | 包含账号数: ${task.selectedTokens.length}`);
  }
}

registerSchedules();

fs.watchFile(CONFIG_PATH, { interval: 3000 }, () => {
  console.log(`\n[${new Date().toLocaleString()}] 检测到 config.json 变更，重新加载定时计划...`);
  try {
    registerSchedules();
  } catch (e) {
    console.error('重载配置失败:', e.message);
  }
});

if (process.argv.includes('--now')) {
  const targetId = process.argv[process.argv.indexOf('--now') + 1];
  const config = loadConfig();
  const firstEnabled = (config.scheduledTasks || []).find((t) => (targetId ? t.id === targetId : t.enabled));
  if (firstEnabled) {
    executeScheduledTask(firstEnabled.id);
  }
}
