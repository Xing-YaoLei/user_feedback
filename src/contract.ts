/**
 * 契约描述模型。
 *
 * 契约记录字段支持：
 *  - 标量：string / bool / enum / int64（有符号 64 位）/ bytes（标准 base64）
 *  - 消息：message（引用另一条记录）
 *  - repeated：标量或消息的重复字段
 *  - oneof：组内至多一个成员被赋值（跨来源同样生效）
 *  - nullable：显式 null 是否合法（消息字段默认允许 null）
 *  - jsonName：声明的 JSON 别名（原名与别名均可匹配，两种拼写同现报冲突）
 */

export type ScalarKind = 'string' | 'bool' | 'enum' | 'int64' | 'bytes';
export type FieldKind = ScalarKind | 'message';

/** 枚举描述：允许的字符串值集合。 */
export interface EnumType {
  name: string;
  values: readonly string[];
}

/** 字段契约。 */
export interface FieldContract {
  /** 规范原名（同时也是输出消息的键名）。 */
  name: string;
  /** 声明的 JSON 别名；未声明时仅原名可匹配。 */
  jsonName?: string;
  kind: FieldKind;
  /** kind === 'message' 时引用的记录名；kind === 'enum' 时引用的枚举名。 */
  typeRef?: string;
  repeated?: boolean;
  /** oneof 组名：同组内至多一个字段出现。 */
  oneof?: string;
  /** 显式 null 是否允许。消息字段默认 true，标量默认 false。 */
  nullable?: boolean;
}

/** 记录（消息）契约。 */
export interface RecordContract {
  name: string;
  fields: FieldContract[];
}

/** 契约注册表：记录与枚举集中存放，按名引用。 */
export class ContractRegistry {
  readonly records = new Map<string, RecordContract>();
  readonly enums = new Map<string, EnumType>();

  addRecord(record: RecordContract): this {
    if (this.records.has(record.name)) {
      throw new Error(`契约记录重复定义: ${record.name}`);
    }
    const seenNames = new Set<string>();
    const seenAliases = new Set<string>();
    for (const f of record.fields) {
      if (seenNames.has(f.name)) {
        throw new Error(`记录 ${record.name} 内字段原名重复: ${f.name}`);
      }
      seenNames.add(f.name);
      if (f.jsonName !== undefined) {
        if (f.jsonName === f.name) {
          throw new Error(`字段 ${record.name}.${f.name} 的别名与原名相同`);
        }
        if (seenAliases.has(f.jsonName) || seenNames.has(f.jsonName)) {
          throw new Error(`记录 ${record.name} 内别名冲突: ${f.jsonName}`);
        }
        seenAliases.add(f.jsonName);
      }
    }
    this.records.set(record.name, record);
    return this;
  }

  addEnum(en: EnumType): this {
    if (this.enums.has(en.name)) {
      throw new Error(`枚举重复定义: ${en.name}`);
    }
    if (en.values.length === 0) {
      throw new Error(`枚举 ${en.name} 至少需要一个值`);
    }
    if (new Set(en.values).size !== en.values.length) {
      throw new Error(`枚举 ${en.name} 存在重复值`);
    }
    this.enums.set(en.name, en);
    return this;
  }

  getRecord(name: string): RecordContract {
    const r = this.records.get(name);
    if (!r) throw new Error(`未知契约记录: ${name}`);
    return r;
  }

  getEnum(name: string): EnumType {
    const e = this.enums.get(name);
    if (!e) throw new Error(`未知契约枚举: ${name}`);
    return e;
  }

  /** 在一条记录内按“原名或别名”解析字段；无法识别返回 undefined。 */
  resolveField(record: RecordContract, spelling: string): FieldContract | undefined {
    return record.fields.find((f) => f.name === spelling || f.jsonName === spelling);
  }

  /** 字段在当前记录里匹配到的是别名还是原名。 */
  spellingOf(field: FieldContract, spelling: string): 'name' | 'jsonName' {
    return field.name === spelling ? 'name' : 'jsonName';
  }

  /** 字段是否允许显式 null。消息字段默认允许，标量默认拒绝，契约可覆盖。 */
  isNullable(field: FieldContract): boolean {
    if (field.nullable !== undefined) return field.nullable;
    return field.kind === 'message' && !field.repeated;
  }
}
