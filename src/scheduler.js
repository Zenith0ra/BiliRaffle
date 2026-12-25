import { getConfig, appendLog, getSchedulerState, saveSchedulerState, toDateKey } from './store.js';

const DEFAULT_GRACE_MS = 30 * 60 * 1000;

function parseDailyTime(dailyTime) {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(dailyTime || ''));
  if (!match) return null;
  return { hours: Number(match[1]), minutes: Number(match[2]) };
}

// 返回本次应该补跑的“计划日期”(YYYY-MM-DD)，没有到点/已跑过/超出补跑窗口时返回 null。
// 用计划日期而不是当前日期做去重，跨午夜补跑（例如 23:55 的任务在次日 00:05 启动）才不会重复。
export function getDueScheduleDate(config, now = new Date(), lastRunDate = null, graceMs = DEFAULT_GRACE_MS) {
  if (!config?.schedule?.enabled) return null;
  const parsed = parseDailyTime(config.schedule.dailyTime);
  if (!parsed) return null;

  const todayScheduled = new Date(
    now.getFullYear(), now.getMonth(), now.getDate(),
    parsed.hours, parsed.minutes, 0, 0
  );
  let scheduled = todayScheduled;
  if (todayScheduled.getTime() > now.getTime()) {
    // 今天的计划时间还没到，检查昨天那一班是否仍处于补跑窗口（跨午夜场景）
    scheduled = new Date(
      now.getFullYear(), now.getMonth(), now.getDate() - 1,
      parsed.hours, parsed.minutes, 0, 0
    );
  }
  const windowMs = Number.isFinite(Number(graceMs)) ? Math.max(0, Number(graceMs)) : DEFAULT_GRACE_MS;
  const elapsed = now.getTime() - scheduled.getTime();
  if (elapsed < 0 || elapsed > windowMs) return null;
  const dateKey = toDateKey(scheduled);
  if (lastRunDate === dateKey) return null;
  return dateKey;
}

export class DailyScheduler {
  constructor(runDailyJob, options = {}) {
    this.runDailyJob = runDailyJob;
    this.now = options.now || (() => new Date());
    this.graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
    this.getState = options.getState || getSchedulerState;
    this.setState = options.setState || saveSchedulerState;
    this.timer = null;
    this.lastRunDate = null;
    this.ticking = false;
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), 30 * 1000);
    if (typeof this.timer.unref === 'function') this.timer.unref();
    // 服务启动后立即检查一次，配合补跑窗口可覆盖“到点时服务正好在启动/重启”的情况
    this.tick();
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async tick() {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const config = getConfig();
      if (!config.schedule?.enabled) return;

      let state;
      try {
        state = this.getState() || {};
      } catch (err) {
        state = { lastRunDate: this.lastRunDate };
        appendLog('warn', `读取定时任务状态失败，使用内存状态: ${err.message}`);
      }
      const previousDate = state.lastRunDate || null;
      const dueDate = getDueScheduleDate(config, this.now(), previousDate, this.graceMs);
      if (!dueDate) return;

      this.lastRunDate = dueDate;
      try {
        this.setState({ lastRunDate: dueDate });
      } catch (err) {
        appendLog('warn', `保存定时任务状态失败（本次仍会执行，但重启后可能重复）: ${err.message}`);
      }
      appendLog('info', `⏰ 触发每日定时任务 (${config.schedule.dailyTime}，计划日期 ${dueDate})，开始一键发现并参与抽奖`);
      try {
        await this.runDailyJob();
      } catch (err) {
        if (err?.code === 'TASK_BUSY' || /已有任务正在运行/.test(String(err?.message || ''))) {
          // 手动任务还没结束时不能算今天已经跑过，恢复状态让下一轮继续尝试
          this.lastRunDate = previousDate;
          try {
            this.setState({ lastRunDate: previousDate });
          } catch {
            // ignore
          }
          appendLog('warn', '定时任务触发时已有任务在运行，将在下一轮重试');
          return;
        }
        appendLog('error', `定时任务执行异常: ${err.message}`);
      }
    } catch (err) {
      appendLog('error', `定时任务调度异常: ${err.message}`);
    } finally {
      this.ticking = false;
    }
  }
}
