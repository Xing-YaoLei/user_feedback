/**
 * 链路文本与问题/阻断项的人类可读格式化。
 * 发布期解析问题（problems）与回退前检阻断项（blockers）使用同一套结构：
 * { code, chain: Array<string|{name,version,label?}>, chainText?, ... }
 */

/** 把链路段数组渲染为 `app:x → a@1.0.0 → b@2.0.0` */
export function renderChain(chain) {
  return (chain || [])
    .map((seg) => {
      if (seg == null) return String(seg);
      if (typeof seg === 'string') return seg;
      if (seg.label) return seg.label;
      if (seg.name != null && seg.version != null) return `${seg.name}@${seg.version}`;
      return String(seg);
    })
    .join(' → ');
}

/** 渲染单个链路问题/阻断项为一行中文说明 */
export function formatProblemLine(p) {
  const chain = p.chainText || renderChain(p.chain);
  const when = p.recycledAt ? `，回收时间 ${new Date(p.recycledAt).toISOString()}` : '';
  switch (p.code) {
    case 'cycle':
      return `  - [引用环] 具体链路：${chain}`;
    case 'recycled-fragment':
      return `  - [片段已过保留期被回收] 具体链路：${chain}；缺失版本 ${p.name}@${p.version}${when}`;
    case 'missing-fragment':
      return `  - [片段不存在] 具体链路：${chain}；缺少 ${p.name}@${p.version}`;
    case 'integrity-mismatch':
      return `  - [片段内容哈希不一致] 具体链路：${chain}；${p.name}@${p.version} 记录内容与发布时固定的哈希不符`;
    case 'missing-node':
      return `  - [发布图节点缺失] 具体链路：${chain}`;
    case 'depth-exceeded':
      return `  - [引用层级超过上限] 具体链路：${chain}`;
    default:
      return `  - [${p.code}] 具体链路：${chain}`;
  }
}

/** 把一条值来源解释渲染为可读字符串 */
export function describeProvenance(p) {
  if (!p) return '(无来源信息)';
  const src = p.source || {};
  const origin =
    src.kind === 'app'
      ? `应用自身配置 ${src.name ?? ''}（发布 ${src.version ?? ''}）`
      : `团队片段 ${src.name}@${src.version}`;
  const links = (p.chain || [])
    .map((l) => (l.mount ? `${l.name}@${l.version}（挂载点 ${l.mount}）` : `${l.name}@${l.version}`))
    .join(' → ');
  const chainText = links ? `；引用链：${links}` : '';
  return `${p.path} = ${JSON.stringify(p.value ?? '<值未记录>')}  ←  ${origin}，源内位置 ${src.location}${chainText}`;
}
