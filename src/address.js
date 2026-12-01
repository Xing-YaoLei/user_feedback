/**
 * 地址模型。
 *
 * 题面要求：两个机房（网络区）可以使用相同网段，目录里记录的地址必须结合
 * “所属区”才能被正确解释。因此地址对象始终携带 zoneId；两个区里字面量完全
 * 相同的 ip:port 是两个不同地址，不会被当成同一个东西。
 */

/**
 * 规范化一条地址记录。
 * @param {object} record
 * @param {string} record.zoneId 所属区
 * @param {string} record.ip     区内可路由的 IP（可与别区重复）
 * @param {number} record.port   端口
 * @returns {{zoneId:string, ip:string, port:number}}
 */
export function normalizeAddress(record) {
  if (record === null || typeof record !== 'object') {
    throw new TypeError('address record must be an object');
  }
  const { zoneId, ip, port } = record;
  if (typeof zoneId !== 'string' || zoneId.length === 0) {
    throw new TypeError('address.zoneId must be a non-empty string');
  }
  if (typeof ip !== 'string' || ip.length === 0) {
    throw new TypeError('address.ip must be a non-empty string');
  }
  const portNum = Number(port);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    throw new TypeError(`address.port must be an integer in [1,65535], got ${port}`);
  }
  return { zoneId, ip, port: portNum };
}

/**
 * 生成地址的唯一键：同一区内 ip:port 唯一，跨区即使字面量相同也是不同键。
 * @param {{zoneId:string, ip:string, port:number}} address
 * @returns {string}
 */
export function addressKey(address) {
  return `${address.zoneId}::${address.ip}:${address.port}`;
}

/**
 * 面向调用方的可读形式，显式标注所属区，避免裸 ip:port 在同网段场景下产生歧义。
 * @param {{zoneId:string, ip:string, port:number}} address
 * @returns {string}
 */
export function formatAddress(address) {
  return `${address.zoneId}/${address.ip}:${address.port}`;
}
