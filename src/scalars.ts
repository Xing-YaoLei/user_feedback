/**
 * 标量值解析。
 *
 * 路径变量与查询参数的原始值都是字符串，按契约解析；
 * JSON 体里的值已具备 JSON 类型，按同一套契约做严格校验。
 * 64 位有符号整数从十进制字符串恢复 bigint，越界拒绝；
 * bytes 按标准 base64 解码并做往返校验。
 */

import type { ContractRegistry, FieldContract } from './contract.ts';
import type { IssueCode } from './location.ts';

export interface ScalarParseOk {
  ok: true;
  value: string | boolean | bigint | Uint8Array;
}

export interface ScalarParseError {
  ok: false;
  code: IssueCode;
  message: string;
}

export type ScalarParseResult = ScalarParseOk | ScalarParseError;

const INT64_MIN = -9223372036854775808n;
const INT64_MAX = 9223372036854775807n;
/** 严格十进制：可选正负号 + 至少一位数字；不允许空白、指数、十六进制。 */
const DECIMAL_RE = /^[+-]?\d+$/;

/** 标准 base64：长度为 4 的倍数，仅 A–Z a–z 0–9 + /，结尾至多两个 =。 */
const STD_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/**
 * 解析字符串来源（path/query）的标量值。
 */
export function parseScalarFromString(
  field: FieldContract,
  raw: string,
  registry: ContractRegistry,
): ScalarParseResult {
  switch (field.kind) {
    case 'string':
      return { ok: true, value: raw };

    case 'bool': {
      if (raw === 'true') return { ok: true, value: true };
      if (raw === 'false') return { ok: true, value: false };
      return {
        ok: false,
        code: 'BOOL_LITERAL_INVALID',
        message: `布尔字段仅接受字面量 "true"/"false"，收到 ${JSON.stringify(raw)}`,
      };
    }

    case 'enum': {
      const en = registry.getEnum(field.typeRef!);
      if (!en.values.includes(raw)) {
        return {
          ok: false,
          code: 'ENUM_VALUE_INVALID',
          message: `枚举 ${en.name} 不接受值 ${JSON.stringify(raw)}，允许: ${en.values.join(', ')}`,
        };
      }
      return { ok: true, value: raw };
    }

    case 'int64': {
      if (!DECIMAL_RE.test(raw)) {
        return {
          ok: false,
          code: 'TYPE_MISMATCH',
          message: `int64 字段需要十进制整数字符串，收到 ${JSON.stringify(raw)}`,
        };
      }
      let n: bigint;
      try {
        n = BigInt(raw);
      } catch {
        return {
          ok: false,
          code: 'TYPE_MISMATCH',
          message: `int64 字段无法解析 ${JSON.stringify(raw)}`,
        };
      }
      if (n < INT64_MIN || n > INT64_MAX) {
        return {
          ok: false,
          code: 'INT64_OUT_OF_RANGE',
          message: `int64 值 ${raw} 超出有符号 64 位范围 [${INT64_MIN}, ${INT64_MAX}]`,
        };
      }
      return { ok: true, value: n };
    }

    case 'bytes': {
      if (raw.length === 0 || !STD_BASE64_RE.test(raw)) {
        return {
          ok: false,
          code: 'BYTES_BASE64_INVALID',
          message: `bytes 字段需要标准 base64（含填充），收到 ${JSON.stringify(raw)}`,
        };
      }
      const decoded = Buffer.from(raw, 'base64');
      // 往返校验：拒绝非法字母表混入或填充错误的输入。
      if (decoded.toString('base64') !== raw) {
        return {
          ok: false,
          code: 'BYTES_BASE64_INVALID',
          message: `bytes 字段的 base64 输入未通过往返校验: ${JSON.stringify(raw)}`,
        };
      }
      return { ok: true, value: new Uint8Array(decoded) };
    }

    case 'message':
      return {
        ok: false,
        code: 'TYPE_MISMATCH',
        message: '消息字段不能按标量字符串解析',
      };
  }
}

/**
 * 校验并转换 JSON 体中的标量值（int64 必须是十进制字符串，bool 必须是布尔，
 * bytes 必须是 base64 字符串，enum/string 必须是字符串）。
 */
export function parseScalarFromJson(
  field: FieldContract,
  raw: unknown,
  registry: ContractRegistry,
): ScalarParseResult {
  switch (field.kind) {
    case 'string':
      if (typeof raw !== 'string') {
        return {
          ok: false,
          code: 'TYPE_MISMATCH',
          message: `string 字段需要 JSON 字符串，收到 ${jsonTypeName(raw)}`,
        };
      }
      return { ok: true, value: raw };

    case 'bool':
      if (typeof raw !== 'boolean') {
        return {
          ok: false,
          code: 'TYPE_MISMATCH',
          message: `bool 字段需要 JSON 布尔值，收到 ${jsonTypeName(raw)}`,
        };
      }
      return { ok: true, value: raw };

    case 'enum': {
      if (typeof raw !== 'string') {
        return {
          ok: false,
          code: 'TYPE_MISMATCH',
          message: `enum 字段需要 JSON 字符串，收到 ${jsonTypeName(raw)}`,
        };
      }
      const en = registry.getEnum(field.typeRef!);
      if (!en.values.includes(raw)) {
        return {
          ok: false,
          code: 'ENUM_VALUE_INVALID',
          message: `枚举 ${en.name} 不接受值 ${JSON.stringify(raw)}，允许: ${en.values.join(', ')}`,
        };
      }
      return { ok: true, value: raw };
    }

    case 'int64': {
      // JSON number 无法无损承载 64 位整数：必须是十进制字符串。
      if (typeof raw !== 'string') {
        return {
          ok: false,
          code: 'TYPE_MISMATCH',
          message: `int64 字段需要十进制 JSON 字符串（number 无法无损承载 64 位整数），收到 ${jsonTypeName(raw)}`,
        };
      }
      return parseScalarFromString(field, raw, registry);
    }

    case 'bytes': {
      if (typeof raw !== 'string') {
        return {
          ok: false,
          code: 'TYPE_MISMATCH',
          message: `bytes 字段需要 base64 JSON 字符串，收到 ${jsonTypeName(raw)}`,
        };
      }
      return parseScalarFromString(field, raw, registry);
    }

    case 'message':
      return {
        ok: false,
        code: 'TYPE_MISMATCH',
        message: '消息字段不能按标量解析',
      };
  }
}

function jsonTypeName(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}
