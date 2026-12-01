'use strict';

/**
 * 校验报告的呈现与「跳回原编辑处」适配器。
 *
 * 配置编辑页可以直接消费 error.locations（{ file, line, column }），
 * 也可以用 jumpTargets() 得到带 target 字符串的跳转描述，
 * 或用 createEditorLocator() 得到一个可注入 open 实现的定位适配器
 * （测试中注入记录器即可可控地验证「错误到底跳到了哪条声明」）。
 */

const { formatLocation } = require('./location');

/** 一条错误对应的全部跳转目标（与 error.locations 同序）。 */
function jumpTargets(error) {
  if (!error || !Array.isArray(error.locations)) return [];
  return error.locations.map((location, index) => ({
    location: location ?? null,
    file: location?.file ?? null,
    line: location?.line ?? null,
    column: location?.column ?? null,
    target: formatLocation(location),
    role: index === 0 ? 'primary' : 'participant',
    ruleId: error.ruleId ?? null,
    code: error.code ?? null,
    path: error.path ?? null,
  }));
}

/** 把单条错误渲染为多行中文文本（含最终路径与跳转位置）。 */
function formatError(error) {
  const lines = [`[${error.code}] ${error.message}`];
  if (error.path) lines.push(`  最终路径: ${error.path}`);
  const targets = jumpTargets(error);
  if (targets.length === 0) {
    lines.push('  跳转位置: （无可用声明位置）');
  } else {
    targets.forEach((target, index) => {
      lines.push(`  跳转位置#${index + 1}${target.role === 'primary' ? '(主)' : ''}: ${target.target}`);
    });
  }
  return lines.join('\n');
}

/** 渲染整份校验报告。 */
function formatReport(report) {
  if (!report) return '（空报告）';
  if (report.ok) {
    const ruleCount = Array.isArray(report.rules) ? report.rules.length : 0;
    return `校验通过：${ruleCount} 条规则全部满足，没有错误。`;
  }
  const header = `校验未通过：共 ${report.errors.length} 个错误`;
  const body = report.errors.map((error, index) => `--- 错误 ${index + 1} ---\n${formatError(error)}`).join('\n\n');
  return `${header}\n${body}`;
}

/**
 * 创建编辑页定位适配器。
 * @param {object} [options]
 * @param {(jump:object)=>void} [options.open] 实际打开编辑器位置的回调（可注入）
 * @returns {{opened:Array, openLocation:Function, openError:Function, openReport:Function}}
 */
function createEditorLocator(options = {}) {
  const opened = [];

  function openLocation(location, context = {}) {
    const jump = {
      location: location ? { ...location } : null,
      target: formatLocation(location),
      openedAt: context.openedAt ?? null,
      ...context,
    };
    opened.push(jump);
    if (typeof options.open === 'function') options.open(jump);
    return jump;
  }

  /**
   * 打开一条错误对应的声明位置。
   * @param {object} error ReportError
   * @param {object} [opts] all=true 时打开全部参与位置，否则只打开主位置
   */
  function openError(error, opts = {}) {
    const targets = jumpTargets(error);
    const chosen = opts.all ? targets : targets.slice(0, 1);
    return chosen.map((target) =>
      openLocation(target.location, {
        kind: 'error-jump',
        code: error.code,
        ruleId: error.ruleId,
        path: error.path,
        role: target.role,
      }),
    );
  }

  /** 打开整份报告中每条错误的主位置。 */
  function openReport(report, opts = {}) {
    return (report?.errors ?? []).flatMap((error) => openError(error, opts));
  }

  return { opened, openLocation, openError, openReport };
}

module.exports = {
  jumpTargets,
  formatError,
  formatReport,
  createEditorLocator,
};
