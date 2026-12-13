import { getConfig, getTodayKey, appendLog } from './store.js';

export class DailyScheduler {
  constructor(runDailyJob) {
    this.runDailyJob = runDailyJob;
    this.timer = null;
    this.lastRunDate = null;
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), 30 * 1000);
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async tick() {
    const config = getConfig();
    if (!config.schedule?.enabled) return;

    const today = getTodayKey();
    if (this.lastRunDate === today) return;

    const [targetH, targetM] = String(config.schedule.dailyTime || '10:30')
      .split(':')
      .map((n) => Number(n));
    if (Number.isNaN(targetH) || Number.isNaN(targetM)) return;

    const now = new Date();
    if (now.getHours() === targetH && now.getMinutes() >= targetM && now.getMinutes() <= targetM + 2) {
      this.lastRunDate = today;
      appendLog('info', `⏰ 触发每日定时任务 (${config.schedule.dailyTime})，开始一键发现并参与抽奖`);
      try {
        await this.runDailyJob();
      } catch (err) {
        appendLog('error', `定时任务执行异常: ${err.message}`);
      }
    }
  }
}
