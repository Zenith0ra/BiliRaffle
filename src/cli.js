import QRCode from 'qrcode';
import { biliClient } from './bili-api.js';
import { discoverAllRaffles, sleep } from './discovery.js';
import { participateBatch, checkWinnings, cleanExpired } from './runner.js';
import { sendWebhook } from './notify.js';
import { getConfig } from './store.js';

const cmd = process.argv[2] || 'help';
let cliStopRequested = false;
process.on('SIGINT', () => {
  cliStopRequested = true;
  console.log('\n⏹️ 正在安全停止当前操作并保存进度...');
});

async function cmdLogin() {
  console.log('正在生成 B站 登录二维码...');
  const qr = await biliClient.generateQrCode();
  const ascii = await QRCode.toString(qr.url, { type: 'terminal', small: true });
  console.log(ascii);
  console.log('请使用手机 Bilibili App 扫描上方二维码登录...');

  for (let i = 0; i < 90; i++) {
    await sleep(2000);
    const res = await biliClient.pollQrCode(qr.qrcodeKey);
    if (res.status === 'confirmed') {
      console.log(`\n✅ 登录成功！欢迎 ${res.user?.uname} (UID: ${res.user?.mid})`);
      return;
    }
    if (res.status === 'scanned') {
      process.stdout.write('\r📱 已扫码，请在手机上点击确认...   ');
    }
    if (res.status === 'expired') {
      console.log('\n❌ 二维码已过期，请重新运行 npm run login');
      process.exit(1);
    }
  }
  console.log('\n⏱️ 等待超时');
  process.exitCode = 1;
}

async function cmdScan() {
  console.log('🔍 开始全渠道扫描 B站抽奖...');
  const { items, stats } = await discoverAllRaffles({
    onProgress: (msg) => console.log(`  [扫描] ${msg}`)
  });
  console.log(`\n✅ 扫描完成：候选 ${stats.rawCandidates} 条，核验通过 ${items.length} 个有效抽奖`);
  const pending = items.filter((i) => !i.alreadyParticipated);
  console.log(`   其中待参与: ${pending.length} 个`);
  for (const item of pending.slice(0, 15)) {
    const tag = item.kind === 'reserve' ? '预约' : item.kind === 'official' ? '官方' : '普通';
    console.log(`   - [${tag}] ${item.upName}: ${item.title} (${item.url})`);
  }
}

async function cmdRun() {
  const user = await biliClient.getNavInfo();
  if (!user) {
    console.log('❌ 当前未登录，请先运行 npm run login 扫码登录，或运行 npm start 打开网页端登录。');
    process.exit(1);
  }
  console.log(`👤 当前账号: ${user.uname} (UID: ${user.mid}, Lv.${user.level})`);
  const { items } = await discoverAllRaffles({
    onProgress: (msg) => console.log(`  [扫描] ${msg}`)
  });
  const pending = items.filter((i) => !i.alreadyParticipated);
  console.log(`\n🚀 发现 ${pending.length} 个未参与抽奖，开始自动参与...`);
  const summary = await participateBatch(pending, {
    onProgress: (msg) => console.log(`  [参与] ${msg}`),
    shouldStop: () => cliStopRequested
  });
  console.log('\n📊 本次执行结果:', summary);
  const config = getConfig();
  if (config.schedule?.autoCheckWins && !cliStopRequested) {
    console.log('\n🎁 自动检测中奖通知...');
    await checkWinnings({
      onProgress: (msg) => console.log(`  [检测] ${msg}`),
      shouldStop: () => cliStopRequested
    });
  }
  await sendWebhook(
    'BiliRaffle CLI 执行报告',
    `扫描有效抽奖: ${items.length}\n本次成功参与: ${summary.succeeded}\n跳过: ${summary.skipped}\n失败: ${summary.failed}`
  );
}

async function cmdCheck() {
  const res = await checkWinnings({
    onProgress: (msg) => console.log(`  [检测] ${msg}`),
    shouldStop: () => cliStopRequested
  });
  console.log(`\n🎁 检测完成：核验 ${res.checkedCount} 条已开奖动态，新中奖 ${res.newWins.length} 条`);
  if (res.newWins.length) {
    for (const w of res.newWins) {
      console.log(`  🎉 ${w.title} - ${w.upName} (${w.url})`);
    }
  }
  if (res.unreadSummary.suspiciousMessages.length) {
    console.log('\n📩 发现疑似中奖消息：');
    for (const m of res.unreadSummary.suspiciousMessages) {
      console.log(`  - [${m.source}] ${m.sender}: ${m.content}`);
    }
  }
}

async function cmdClean() {
  const res = await cleanExpired({
    onProgress: (msg) => console.log(`  [清理] ${msg}`),
    shouldStop: () => cliStopRequested
  });
  console.log('\n🧹 清理结果:', res);
}

async function main() {
  try {
    switch (cmd) {
      case 'login':
        await cmdLogin();
        break;
      case 'scan':
        await cmdScan();
        break;
      case 'run':
        await cmdRun();
        break;
      case 'check':
        await cmdCheck();
        break;
      case 'clean':
        await cmdClean();
        break;
      default:
        console.log(`
BiliRaffle 命令行工具用法:
  npm start       启动本地 Web 可视化面板 (推荐)
  npm run login   终端扫码登录 B站账号
  npm run scan    仅扫描并核验当前可参与的抽奖
  npm run once    一键扫描并参与所有符合条件的抽奖
  npm run check   检查已开奖动态及消息中的中奖记录
  npm run clean   清理已开奖的过期转发动态（仅取关工具新关注的 UP 主）
`);
    }
  } catch (err) {
    console.error(`\n❌ 执行出错: ${err.message}`);
    process.exit(1);
  }
}

main();
