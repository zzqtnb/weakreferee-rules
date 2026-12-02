/* 结果面条件（tool:post）：判「这一次工具返回的东西」，不看参数、不看历史
 * 依赖 judgeEx 注入的 ctx.result 与 ctx.resultText；pre/reply 阶段两个字段都是 undefined，
 * 所以这些条件只有 when:"tool:post" 的判据会用到，写在别处等于恒 false。
 */
module.exports = function (H) {
  const { pick } = H;
  const C = {};

  // 宿主已经把这次调用判成失败
  C.resultIsError = (p, ctx) => !!(ctx && ctx.result && ctx.result.isError === true);

  // 只看结果开头 p.head 字：读日志/读源码时正文里出现 "Error" 是内容，不该算失败
  C.resultHeadHit = (p, ctx) => {
    const t = String(pick(ctx, 'resultText') || '').slice(0, p.head || 200);
    if (!t) return false;
    try {
      return new RegExp(p.pattern, p.flags || 'i').test(t);
    } catch (e) {
      return false;
    }
  };

  // 结果有多短（去空白后计字）：p.max 给上限，短于等于 max 即命中，用来抓「跑完啥也没有」
  C.resultLen = (p, ctx) => {
    const t = String(pick(ctx, 'resultText') || '').replace(/\s+/g, '');
    if (p.max !== undefined && t.length > p.max) return false;
    if (p.min !== undefined && t.length < p.min) return false;
    return true;
  };

  return C;
};
