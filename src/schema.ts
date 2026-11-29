// Schema 结构校验：名称、字段编号、类型引用、UTF-8 字节上界、重复数量等。
// 校验失败直接抛出带字段路径的错误；通过后返回原 schema（已规范化默认值）。

import type { OneofField, RecordDef, Schema } from "./types.ts";
import { MAX_FIELD_NUMBER } from "./varint.ts";

const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SCALARS = new Set(["bool", "uint64", "sint64", "string", "bytes"]);

function assert(cond: boolean, message: string): asserts cond {
  if (!cond) throw new Error(`Schema 校验失败：${message}`);
}

export function validateSchema(schema: Schema): Schema {
  assert(schema && typeof schema === "object", "schema 必须是对象");
  assert(Array.isArray(schema.records) && schema.records.length > 0, "records 必须是非空数组");

  const names = new Set<string>();
  for (const rec of schema.records) {
    assert(rec && typeof rec === "object" && typeof rec.name === "string", "记录必须含字符串 name");
    assert(NAME_RE.test(rec.name), `记录名 ${rec.name} 不是合法标识符`);
    assert(!names.has(rec.name), `记录名重复：${rec.name}`);
    names.add(rec.name);
    assert(Array.isArray(rec.fields), `记录 ${rec.name} 的 fields 必须是数组`);
  }
  assert(names.has(schema.root), `根记录 ${schema.root} 不存在`);

  for (const rec of schema.records) {
    validateFields(rec, names);
  }
  return schema;
}

function validateFields(rec: RecordDef, recordNames: Set<string>): void {
  const fieldNames = new Set<string>();
  const fieldNumbers = new Set<number>();

  for (const field of rec.fields) {
    assert(field && typeof field === "object" && typeof field.kind === "string",
      `${rec.name}: 字段必须是对象且含 kind`);
    assert(NAME_RE.test(field.name), `${rec.name}: 字段名 ${field.name} 非法`);
    assert(!fieldNames.has(field.name), `${rec.name}: 字段名重复 ${field.name}`);
    fieldNames.add(field.name);

    // oneof 容器本身没有字段编号，其选项编号在 validateOneof 内登记
    if (field.kind !== "oneof") {
      validateNumber(rec.name, field.name, field.number, fieldNumbers);
    }

    switch (field.kind) {
      case "scalar": {
        assert(SCALARS.has(field.scalar), `${rec.name}.${field.name}: 未知标量类型 ${field.scalar}`);
        assert(typeof field.required === "boolean",
          `${rec.name}.${field.name}: required 必须是布尔值`);
        if (field.scalar === "string" || field.scalar === "bytes") {
          validateMaxBytes(rec.name, field.name, field.maxBytes);
        }
        break;
      }
      case "message": {
        assert(recordNames.has(field.record),
          `${rec.name}.${field.name}: 引用了不存在的记录 ${field.record}`);
        assert(typeof field.required === "boolean",
          `${rec.name}.${field.name}: required 必须是布尔值`);
        break;
      }
      case "repeated": {
        const count = typeof field.maxCount === "bigint"
          ? field.maxCount
          : BigInt(field.maxCount);
        assert(
          (typeof field.maxCount === "bigint" ||
            (Number.isInteger(field.maxCount) && field.maxCount >= 0)) &&
            count >= 0n,
          `${rec.name}.${field.name}: maxCount 必须是非负整数或非负 bigint`,
        );
        if (field.element === "message") {
          assert(typeof field.record === "string" && recordNames.has(field.record),
            `${rec.name}.${field.name}: 重复记录引用缺失或不存在`);
        } else {
          assert(SCALARS.has(field.element),
            `${rec.name}.${field.name}: 未知重复元素类型 ${field.element}`);
          assert(field.record === undefined,
            `${rec.name}.${field.name}: 标量重复字段不应携带 record`);
          if (field.element === "string" || field.element === "bytes") {
            validateMaxBytes(rec.name, field.name, field.maxBytes);
          }
        }
        break;
      }
      case "oneof": {
        validateOneof(rec.name, field, recordNames, fieldNumbers);
        break;
      }
      default: {
        // 穷尽性检查：能走到这里说明 Field 联合新增了未处理的成员
        const unknown: never = field;
        assert(false, `${rec.name}: 未知字段类型 ${JSON.stringify(unknown)}`);
      }
    }
  }
}

function validateOneof(
  recName: string,
  field: OneofField,
  recordNames: Set<string>,
  outerNumbers: Set<number>,
): void {
  assert(Array.isArray(field.options) && field.options.length > 0,
    `${recName}.${field.name}: oneof 至少需要一个选项`);
  assert((field as { number?: unknown }).number === undefined,
    `${recName}.${field.name}: oneof 容器不携带编号，编号定义在各选项上`);
  const optionNames = new Set<string>();
  for (const opt of field.options) {
    assert(NAME_RE.test(opt.name), `${recName}.${field.name}: 选项名 ${opt.name} 非法`);
    assert(!optionNames.has(opt.name),
      `${recName}.${field.name}: 选项名重复 ${opt.name}`);
    optionNames.add(opt.name);
    validateNumber(recName, `${field.name}.${opt.name}`, opt.number, outerNumbers);
    if (opt.type === "message") {
      assert(typeof opt.record === "string" && recordNames.has(opt.record),
        `${recName}.${field.name}.${opt.name}: oneof 记录引用缺失或不存在`);
    } else {
      assert(SCALARS.has(opt.type),
        `${recName}.${field.name}.${opt.name}: 未知选项类型 ${opt.type}`);
      if (opt.type === "string" || opt.type === "bytes") {
        validateMaxBytes(recName, `${field.name}.${opt.name}`, opt.maxBytes);
      }
    }
  }
}

function validateNumber(
  recName: string,
  path: string,
  num: number,
  seen: Set<number>,
): void {
  assert(Number.isInteger(num) && num >= 1 && num <= MAX_FIELD_NUMBER,
    `${recName}.${path}: 字段编号必须是 1..${MAX_FIELD_NUMBER} 的整数`);
  assert(!seen.has(num), `${recName}.${path}: 字段编号 ${num} 重复`);
  seen.add(num);
}

function validateMaxBytes(recName: string, path: string, maxBytes: number | undefined): void {
  assert(Number.isInteger(maxBytes) && (maxBytes as number) >= 0,
    `${recName}.${path}: 字符串/字节字段必须给出非负整数 maxBytes`);
}
