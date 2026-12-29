import type {
  Column,
  ForeignKey,
  Index,
  Schema,
  Table,
  Trigger,
  View,
} from "./schema.js";
import { asciiLower, quoteIdent } from "./utils.js";

export type MigrationStepKind = "sql" | "destructive" | "manual" | "comment";

export interface MigrationStep {
  kind: MigrationStepKind;
  sql: string;
}

export interface MigrationResult {
  steps: MigrationStep[];
  complete: boolean;
}

const isVirtualTableSql = (sql: string): boolean =>
  /^\s*CREATE\s+VIRTUAL\s+TABLE\b/iu.test(sql);

const sqlEquals = (left: string, right: string): boolean =>
  left.trim() === right.trim();

const isSqlBoundary = (char: string): boolean =>
  char === "" || !/[a-z0-9_]/u.test(char);

const createdIndexName = (sql: string): string | null => {
  const match = sql.match(
    /^\s*CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"(?<quoted>[^"]+)"|`(?<backtick>[^`]+)`|\[(?<bracket>[^\]]+)\]|(?<bare>\S+))/iu
  );
  return (
    match?.groups?.quoted ||
    match?.groups?.backtick ||
    match?.groups?.bracket ||
    match?.groups?.bare ||
    null
  );
};

const SHADOW_SUFFIXES = [
  "_data",
  "_idx",
  "_content",
  "_docsize",
  "_config",
  "_segments",
  "_segdir",
  "_stat",
  "_node",
  "_rowid",
  "_parent",
];

const explicitIndexes = (table: Table): Index[] =>
  table.indexes.filter((index) => index.origin === "c");

const implicitIndexes = (table: Table): Index[] =>
  table.indexes.filter((index) => index.origin !== "c");

const implicitIndexKey = (index: Index): string =>
  [
    index.origin,
    index.unique ? "1" : "0",
    index.partial ? "1" : "0",
    index.columns.map((column) => asciiLower(column)).join(","),
  ].join("|");

const implicitIndexesEqual = (left: Table, right: Table): boolean => {
  const leftKeys = implicitIndexes(left).map(implicitIndexKey).toSorted();
  const rightKeys = implicitIndexes(right).map(implicitIndexKey).toSorted();
  return (
    leftKeys.length === rightKeys.length &&
    leftKeys.every((key, index) => key === rightKeys[index])
  );
};

const columnHasInlineUnique = (table: Table, columnName: string): boolean =>
  table.indexes.some(
    (index) =>
      index.origin !== "c" &&
      index.unique &&
      index.columns.length === 1 &&
      asciiLower(index.columns[0] ?? "") === asciiLower(columnName)
  );

const columnsEqual = (left: Column, right: Column): boolean =>
  left.name === right.name &&
  left.type === right.type &&
  left.notnull === right.notnull &&
  left.dflt_value === right.dflt_value &&
  left.pk === right.pk;

const foreignKeyGroupKey = (group: ForeignKey[]): string =>
  group
    .toSorted((left, right) => left.seq - right.seq)
    .map((fk) =>
      [
        asciiLower(fk.table),
        asciiLower(fk.from),
        asciiLower(fk.to),
        fk.on_update,
        fk.on_delete,
        fk.match,
      ].join("|")
    )
    .join(">");

const groupForeignKeys = (rows: ForeignKey[]): string[] => {
  const groups = new Map<number, ForeignKey[]>();
  for (const fk of rows) {
    const existing = groups.get(fk.id);
    if (existing) {
      existing.push(fk);
    } else {
      groups.set(fk.id, [fk]);
    }
  }
  return [...groups.values()].map(foreignKeyGroupKey).toSorted();
};

const foreignKeysEqual = (left: ForeignKey[], right: ForeignKey[]): boolean => {
  const leftKeys = groupForeignKeys(left);
  const rightKeys = groupForeignKeys(right);
  return (
    leftKeys.length === rightKeys.length &&
    leftKeys.every((key, index) => key === rightKeys[index])
  );
};

const skipQuoted = (sql: string, start: number): number => {
  const quote = sql[start];
  if (quote !== "'" && quote !== '"' && quote !== "`") {
    return start;
  }
  let index = start + 1;
  while (index < sql.length) {
    if (sql[index] === quote) {
      if (sql[index + 1] === quote) {
        index += 2;
        continue;
      }
      return index;
    }
    index += 1;
  }
  return sql.length - 1;
};

const skipComment = (sql: string, start: number): number => {
  if (sql[start] === "-" && sql[start + 1] === "-") {
    const end = sql.indexOf("\n", start + 2);
    return end === -1 ? sql.length - 1 : end;
  }
  if (sql[start] === "/" && sql[start + 1] === "*") {
    const end = sql.indexOf("*/", start + 2);
    return end === -1 ? sql.length - 1 : end + 1;
  }
  return start;
};

const skipTrivia = (sql: string, start: number): number => {
  let index = start;
  while (index < sql.length) {
    const char = sql[index] ?? "";
    if (/\s/u.test(char)) {
      index += 1;
      continue;
    }
    const skipped = skipComment(sql, index);
    if (skipped !== index) {
      index = skipped + 1;
      continue;
    }
    break;
  }
  return index;
};

const findTableBody = (
  sql: string
): { body: string; options: string } | null => {
  let index = 0;
  while (index < sql.length) {
    const char = sql[index] ?? "";
    if (char === "'" || char === '"' || char === "`") {
      index = skipQuoted(sql, index) + 1;
      continue;
    }
    const skipped = skipComment(sql, index);
    if (skipped !== index) {
      index = skipped + 1;
      continue;
    }
    if (char === "(") {
      let depth = 0;
      const start = index;
      while (index < sql.length) {
        const current = sql[index] ?? "";
        if (current === "'" || current === '"' || current === "`") {
          index = skipQuoted(sql, index);
        } else {
          const commentEnd = skipComment(sql, index);
          if (commentEnd !== index) {
            index = commentEnd;
          } else if (current === "(") {
            depth += 1;
          } else if (current === ")") {
            depth -= 1;
            if (depth === 0) {
              return {
                body: sql.slice(start + 1, index),
                options: sql.slice(index + 1),
              };
            }
          }
        }
        index += 1;
      }
      return null;
    }
    index += 1;
  }
  return null;
};

const splitSqlList = (sql: string): string[] => {
  const parts: string[] = [];
  let start = 0;
  let depth = 0;
  let index = 0;
  while (index < sql.length) {
    const char = sql[index] ?? "";
    if (char === "'" || char === '"' || char === "`") {
      index = skipQuoted(sql, index) + 1;
      continue;
    }
    const skipped = skipComment(sql, index);
    if (skipped !== index) {
      index = skipped + 1;
      continue;
    }
    if (char === "(") {
      depth += 1;
    } else if (char === ")") {
      depth -= 1;
    } else if (char === "," && depth === 0) {
      parts.push(sql.slice(start, index).trim());
      start = index + 1;
    }
    index += 1;
  }
  const tail = sql.slice(start).trim();
  if (tail.length > 0) {
    parts.push(tail);
  }
  return parts;
};

const stripComments = (sql: string): string => {
  let result = "";
  let index = 0;
  while (index < sql.length) {
    const char = sql[index] ?? "";
    if (char === "'" || char === '"' || char === "`") {
      const end = skipQuoted(sql, index);
      result += sql.slice(index, end + 1);
      index = end + 1;
      continue;
    }
    const skipped = skipComment(sql, index);
    if (skipped !== index) {
      result += " ";
      index = skipped + 1;
      continue;
    }
    result += char;
    index += 1;
  }
  return result;
};

const normalizeSqlFragment = (sql: string): string => {
  const stripped = stripComments(sql);
  let result = "";
  let index = 0;
  let pendingSpace = false;
  while (index < stripped.length) {
    const char = stripped[index] ?? "";
    if (char === "'" || char === '"' || char === "`") {
      if (pendingSpace && result.length > 0) {
        result += " ";
      }
      pendingSpace = false;
      const end = skipQuoted(stripped, index);
      const quoted = stripped.slice(index, end + 1);
      if (char === "'") {
        result += quoted;
      } else {
        const quote = char;
        result += quoted.slice(1, -1).replaceAll(`${quote}${quote}`, quote);
      }
      index = end + 1;
      continue;
    }
    if (char === "[") {
      if (pendingSpace && result.length > 0) {
        result += " ";
      }
      pendingSpace = false;
      const end = stripped.indexOf("]", index + 1);
      result +=
        end === -1 ? stripped.slice(index + 1) : stripped.slice(index + 1, end);
      index = end === -1 ? stripped.length : end + 1;
      continue;
    }
    if (/\s/u.test(char)) {
      pendingSpace = true;
      index += 1;
      continue;
    }
    if (pendingSpace && result.length > 0) {
      result += " ";
    }
    pendingSpace = false;
    result += char;
    index += 1;
  }
  return result.trim();
};

const clauseColumnName = (clause: string): string | null => {
  const trimmed = stripComments(clause).trim();
  if (/^(?:CONSTRAINT|PRIMARY|UNIQUE|CHECK|FOREIGN)\b/iu.test(trimmed)) {
    return null;
  }
  if (
    trimmed.startsWith('"') ||
    trimmed.startsWith("`") ||
    trimmed.startsWith("'")
  ) {
    const quote = trimmed[0] ?? '"';
    const end = skipQuoted(trimmed, 0);
    return trimmed.slice(1, end).replaceAll(`${quote}${quote}`, quote);
  }
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    return end === -1 ? null : trimmed.slice(1, end);
  }
  const match = trimmed.match(/^(?<name>[^\s(]+)/u);
  return match?.groups?.name ?? null;
};

const tableClauses = (
  sql: string
): { columns: Map<string, string>; constraints: string[] } => {
  const parsed = findTableBody(sql);
  const columns = new Map<string, string>();
  const constraints: string[] = [];
  if (!parsed) {
    return { columns, constraints };
  }
  for (const raw of splitSqlList(parsed.body)) {
    const clause = stripComments(raw).trim();
    const name = clauseColumnName(clause);
    if (name) {
      columns.set(asciiLower(name), clause);
    } else if (clause.length > 0) {
      constraints.push(normalizeSqlFragment(clause));
    }
  }
  return { columns, constraints };
};

const columnClauses = (sql: string): Map<string, string> =>
  tableClauses(sql).columns;

const readCheckClause = (
  sql: string,
  index: number
): { clause: string; nextIndex: number } | null => {
  if (
    sql.slice(index, index + 5).toUpperCase() !== "CHECK" ||
    (index !== 0 && /[A-Za-z0-9_]/u.test(sql[index - 1] ?? ""))
  ) {
    return null;
  }
  const start = skipTrivia(sql, index + 5);
  if (sql[start] !== "(") {
    return null;
  }
  let cursor = start;
  let depth = 0;
  while (cursor < sql.length) {
    const current = sql[cursor] ?? "";
    if (current === "'" || current === '"' || current === "`") {
      cursor = skipQuoted(sql, cursor);
    } else {
      const commentEnd = skipComment(sql, cursor);
      if (commentEnd !== cursor) {
        cursor = commentEnd;
      } else if (current === "(") {
        depth += 1;
      } else if (current === ")") {
        depth -= 1;
        if (depth === 0) {
          return {
            clause: sql.slice(start, cursor + 1),
            nextIndex: cursor + 1,
          };
        }
      }
    }
    cursor += 1;
  }
  return { clause: "", nextIndex: index + 1 };
};

const extractCheckClauses = (sql: string): string[] => {
  const clauses: string[] = [];
  let index = 0;
  while (index < sql.length) {
    const char = sql[index] ?? "";
    if (char === "'" || char === '"' || char === "`") {
      index = skipQuoted(sql, index) + 1;
      continue;
    }
    const skipped = skipComment(sql, index);
    if (skipped !== index) {
      index = skipped + 1;
      continue;
    }
    const check = readCheckClause(sql, index);
    if (check) {
      if (check.clause.length > 0) {
        clauses.push(check.clause);
      }
      index = check.nextIndex;
      continue;
    }
    index += 1;
  }
  return clauses.toSorted();
};

const tableOptionsKey = (sql: string): string => {
  const options = findTableBody(sql)?.options ?? "";
  const stripped = options
    .replaceAll(/--[^\n]*/gu, " ")
    .replaceAll(/\/\*[\s\S]*?\*\//gu, " ");
  return [
    /\bWITHOUT\s+ROWID\b/iu.test(stripped) ? "without-rowid" : "",
    /\bSTRICT\b/iu.test(stripped) ? "strict" : "",
  ].join("|");
};

const isSqlNullDefault = (value: string | null): boolean =>
  value !== null && /^NULL$/iu.test(value.trim());

const isConstantDefault = (value: string | null): boolean => {
  if (value === null) {
    return true;
  }
  const trimmed = value.trim();
  if (/^(?:NULL|TRUE|FALSE)$/iu.test(trimmed)) {
    return true;
  }
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/u.test(trimmed)) {
    return true;
  }
  return /^(?:'(?:''|[^'])*'|"(?:[^"]|"")*"|[xX]'(?:[0-9a-fA-F]{2})*')$/u.test(
    trimmed
  );
};

const columnClauseRemainder = (clause: string): string => {
  const trimmed = clause.trim();
  const cleaned = stripComments(trimmed).trim();
  if (
    cleaned.startsWith('"') ||
    cleaned.startsWith("`") ||
    cleaned.startsWith("'")
  ) {
    return cleaned.slice(skipQuoted(cleaned, 0) + 1).trim();
  }
  if (cleaned.startsWith("[")) {
    const end = cleaned.indexOf("]");
    return end === -1 ? "" : cleaned.slice(end + 1).trim();
  }
  const match = cleaned.match(/^[^\s(]+/u);
  return match ? cleaned.slice(match[0].length).trim() : cleaned;
};

const addColumnSql = (
  tableName: string,
  column: Column,
  clause: string | undefined
): string => {
  if (clause) {
    const remainder = columnClauseRemainder(clause);
    return `ALTER TABLE ${quoteIdent(tableName)} ADD COLUMN ${quoteIdent(column.name)}${remainder.length > 0 ? ` ${remainder}` : ""};`;
  }
  const parts = [
    `ALTER TABLE ${quoteIdent(tableName)} ADD COLUMN ${quoteIdent(column.name)}`,
  ];
  if (column.type.length > 0) {
    parts.push(column.type);
  }
  if (column.notnull !== 0) {
    parts.push("NOT NULL");
  }
  if (column.dflt_value !== null) {
    parts.push(`DEFAULT ${column.dflt_value}`);
  }
  return `${parts.join(" ")};`;
};

const canAddColumn = (
  table: Table,
  column: Column,
  clause: string | undefined
): boolean => {
  if (!clause) {
    return false;
  }
  if (column.pk !== 0) {
    return false;
  }
  if (columnHasInlineUnique(table, column.name)) {
    return false;
  }
  if (
    column.notnull !== 0 &&
    (column.dflt_value === null || isSqlNullDefault(column.dflt_value))
  ) {
    return false;
  }
  if (
    /\bREFERENCES\b/iu.test(clause) &&
    column.dflt_value !== null &&
    !isSqlNullDefault(column.dflt_value)
  ) {
    return false;
  }
  if (/\bCHECK\b/iu.test(clause)) {
    return false;
  }
  return isConstantDefault(column.dflt_value);
};

const sortTablesTopologically = (tables: Table[]): Table[] => {
  const tableMap = new Map(
    tables.map((table) => [asciiLower(table.name), table])
  );
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const sorted: Table[] = [];

  const visit = (tableKey: string) => {
    if (visited.has(tableKey) || visiting.has(tableKey)) {
      return;
    }
    visiting.add(tableKey);
    const table = tableMap.get(tableKey);
    if (table) {
      for (const fk of table.foreignKeys) {
        const depKey = asciiLower(fk.table);
        if (depKey !== tableKey && tableMap.has(depKey)) {
          visit(depKey);
        }
      }
    }
    visiting.delete(tableKey);
    visited.add(tableKey);
    if (table) {
      sorted.push(table);
    }
  };

  for (const table of tables) {
    visit(asciiLower(table.name));
  }
  return sorted;
};

const indexByName = <T extends { name: string }>(items: T[]): Map<string, T> =>
  new Map(items.map((item) => [asciiLower(item.name), item]));

const sqlStep = (sql: string): MigrationStep => ({ kind: "sql", sql });
const destructiveStep = (sql: string): MigrationStep => ({
  kind: "destructive",
  sql,
});
const manualStep = (sql: string): MigrationStep => ({ kind: "manual", sql });
const commentStep = (sql: string): MigrationStep => ({ kind: "comment", sql });

const virtualTableNames = (tables: Table[]): string[] =>
  tables
    .filter((table) => isVirtualTableSql(table.sql))
    .map((table) => asciiLower(table.name));

const isShadowTable = (table: Table, virtualNames: string[]): boolean =>
  virtualNames.some((name) =>
    SHADOW_SUFFIXES.some(
      (suffix) => asciiLower(table.name) === `${name}${suffix}`
    )
  );

const emitCreateTable = (table: Table): MigrationStep[] => {
  if (isVirtualTableSql(table.sql)) {
    return [
      manualStep(`virtual table ${table.name} must be created manually`),
      commentStep(
        `Virtual table (not emitted as executable SQL): ${table.name}`
      ),
      ...table.sql.split("\n").map((line) => commentStep(line)),
    ];
  }
  const steps = [sqlStep(`${table.sql};`)];
  for (const index of explicitIndexes(table)) {
    if (index.sql) {
      steps.push(sqlStep(`${index.sql};`));
    }
  }
  return steps;
};

const collectIndexChanges = (
  from: Table,
  to: Table,
  unavailableColumns: Set<string>
): { drops: MigrationStep[]; creates: MigrationStep[] } => {
  const drops: MigrationStep[] = [];
  const creates: MigrationStep[] = [];
  const fromIndexes = indexByName(explicitIndexes(from));
  const toIndexes = indexByName(explicitIndexes(to));
  const indexReady = (index: Index): boolean => {
    if (
      index.columns.some((column) => unavailableColumns.has(asciiLower(column)))
    ) {
      return false;
    }
    const sql = asciiLower(index.sql ?? "");
    return ![...unavailableColumns].some((column) => {
      let start = 0;
      while (start <= sql.length - column.length) {
        const indexAt = sql.indexOf(column, start);
        if (indexAt === -1) {
          return false;
        }
        const before = indexAt === 0 ? "" : (sql[indexAt - 1] ?? "");
        const after = sql[indexAt + column.length] ?? "";
        if (isSqlBoundary(before) && isSqlBoundary(after)) {
          return true;
        }
        start = indexAt + 1;
      }
      return false;
    });
  };

  for (const [key, index] of fromIndexes) {
    const next = toIndexes.get(key);
    if (!next) {
      drops.push(sqlStep(`DROP INDEX ${quoteIdent(index.name)};`));
      continue;
    }
    if (!sqlEquals(index.sql ?? "", next.sql ?? "")) {
      drops.push(sqlStep(`DROP INDEX ${quoteIdent(index.name)};`));
      if (next.sql) {
        creates.push(
          indexReady(next)
            ? sqlStep(`${next.sql};`)
            : manualStep(
                `index ${next.name} depends on a column that was not added`
              )
        );
      }
    }
  }

  for (const [key, index] of toIndexes) {
    if (!fromIndexes.has(key) && index.sql) {
      creates.push(
        indexReady(index)
          ? sqlStep(`${index.sql};`)
          : manualStep(
              `index ${index.name} depends on a column that was not added`
            )
      );
    }
  }
  return { drops, creates };
};

const existingColumnsAreAppendPrefix = (from: Table, to: Table): boolean => {
  const surviving = from.columns.filter((column) =>
    to.columns.some((next) => asciiLower(next.name) === asciiLower(column.name))
  );
  if (surviving.length > to.columns.length) {
    return false;
  }
  return surviving.every(
    (column, index) =>
      asciiLower(to.columns[index]?.name ?? "") === asciiLower(column.name)
  );
};

const emitAddedColumn = (
  to: Table,
  column: Column,
  key: string,
  fromClauses: Map<string, string>,
  toClauses: Map<string, string>,
  unavailable: Set<string>
): MigrationStep => {
  if (fromClauses.has(key)) {
    unavailable.add(asciiLower(column.name));
    return manualStep(
      `${to.name}.${column.name} changed from a generated column; table rebuild needed`
    );
  }
  const clause = toClauses.get(key);
  if (canAddColumn(to, column, clause) && clause) {
    return sqlStep(addColumnSql(to.name, column, clause));
  }
  unavailable.add(asciiLower(column.name));
  return manualStep(
    `${to.name}.${column.name} cannot be added with ALTER TABLE ADD COLUMN`
  );
};

const emitExistingColumnChange = (
  to: Table,
  previous: Column,
  column: Column,
  key: string,
  fromClauses: Map<string, string>,
  toClauses: Map<string, string>
): MigrationStep | null => {
  if (!columnsEqual(previous, column)) {
    return manualStep(
      `${to.name}.${column.name} changed (${previous.type} -> ${column.type}); table rebuild needed`
    );
  }
  const fromClause = fromClauses.get(key);
  const toClause = toClauses.get(key);
  if (
    fromClause &&
    toClause &&
    normalizeSqlFragment(fromClause) !== normalizeSqlFragment(toClause)
  ) {
    return manualStep(
      `${to.name}.${column.name} definition changed; table rebuild needed`
    );
  }
  return null;
};

const emitRemovedColumn = (from: Table, column: Column): MigrationStep => {
  if (column.pk === 0) {
    return destructiveStep(
      `ALTER TABLE ${quoteIdent(from.name)} DROP COLUMN ${quoteIdent(column.name)};`
    );
  }
  return manualStep(
    `${from.name}.${column.name} is a primary key column and cannot be dropped automatically`
  );
};

const emitAddedGeneratedClause = (
  to: Table,
  key: string,
  clause: string,
  unavailable: Set<string>
): MigrationStep => {
  const remainder = columnClauseRemainder(clause);
  const columnName = clauseColumnName(clause) ?? key;
  if (
    /\bGENERATED\b/iu.test(clause) &&
    !/\bSTORED\b/iu.test(clause) &&
    !/\b(?:PRIMARY\s+KEY|UNIQUE)\b/iu.test(clause)
  ) {
    return sqlStep(
      `ALTER TABLE ${quoteIdent(to.name)} ADD COLUMN ${quoteIdent(columnName)}${remainder.length > 0 ? ` ${remainder}` : ""};`
    );
  }
  unavailable.add(key);
  return manualStep(
    `${to.name}.${key} cannot be added with ALTER TABLE ADD COLUMN`
  );
};

const emitColumnChanges = (
  from: Table,
  to: Table
): { steps: MigrationStep[]; unavailable: Set<string> } => {
  const steps: MigrationStep[] = [];
  const unavailable = new Set<string>();
  const fromColumns = indexByName(from.columns);
  const toColumns = indexByName(to.columns);
  const fromClauses = columnClauses(from.sql);
  const toClauses = columnClauses(to.sql);

  for (const [key, column] of toColumns) {
    const previous = fromColumns.get(key);
    if (!previous) {
      steps.push(
        emitAddedColumn(to, column, key, fromClauses, toClauses, unavailable)
      );
      continue;
    }
    const change = emitExistingColumnChange(
      to,
      previous,
      column,
      key,
      fromClauses,
      toClauses
    );
    if (change) {
      steps.push(change);
    }
  }

  for (const [key, column] of fromColumns) {
    if (!toColumns.has(key)) {
      steps.push(emitRemovedColumn(from, column));
    }
  }

  for (const [key, clause] of fromClauses) {
    if (toClauses.has(key) || fromColumns.has(key)) {
      continue;
    }
    steps.push(
      manualStep(
        `${from.name}.${clauseColumnName(clause) ?? key} generated column was removed; table rebuild needed`
      )
    );
  }

  for (const [key, clause] of toClauses) {
    if (fromClauses.has(key) || toColumns.has(key)) {
      continue;
    }
    steps.push(emitAddedGeneratedClause(to, key, clause, unavailable));
  }

  return { steps, unavailable };
};

const replacedViewNames = (from: View[], to: View[]): Set<string> => {
  const names = new Set<string>();
  const toViews = indexByName(to);
  for (const view of from) {
    const next = toViews.get(asciiLower(view.name));
    if (next && !sqlEquals(view.sql, next.sql)) {
      names.add(asciiLower(view.name));
    }
  }
  return names;
};

const emitViewDrops = (from: View[], to: View[]): MigrationStep[] => {
  const steps: MigrationStep[] = [];
  const toViews = indexByName(to);
  for (const view of from) {
    const next = toViews.get(asciiLower(view.name));
    if (!next || !sqlEquals(view.sql, next.sql)) {
      steps.push(sqlStep(`DROP VIEW ${quoteIdent(view.name)};`));
    }
  }
  return steps;
};

const emitViewCreates = (from: View[], to: View[]): MigrationStep[] => {
  const steps: MigrationStep[] = [];
  const fromViews = indexByName(from);
  for (const view of to) {
    const previous = fromViews.get(asciiLower(view.name));
    if (!previous || !sqlEquals(previous.sql, view.sql)) {
      steps.push(sqlStep(`${view.sql};`));
    }
  }
  return steps;
};

const emitTriggerDrops = (from: Trigger[], to: Trigger[]): MigrationStep[] => {
  const steps: MigrationStep[] = [];
  const toTriggers = indexByName(to);
  for (const trigger of from) {
    const next = toTriggers.get(asciiLower(trigger.name));
    if (!next || !sqlEquals(trigger.sql, next.sql)) {
      steps.push(sqlStep(`DROP TRIGGER ${quoteIdent(trigger.name)};`));
    }
  }
  return steps;
};

const emitTriggerCreates = (
  from: Trigger[],
  to: Trigger[],
  replacedViews: Set<string>
): MigrationStep[] => {
  const steps: MigrationStep[] = [];
  const fromTriggers = indexByName(from);
  for (const trigger of to) {
    const previous = fromTriggers.get(asciiLower(trigger.name));
    if (
      !previous ||
      !sqlEquals(previous.sql, trigger.sql) ||
      replacedViews.has(asciiLower(trigger.table))
    ) {
      steps.push(sqlStep(`${trigger.sql};`));
    }
  }
  return steps;
};

const sharedColumnClausesChanged = (from: Table, to: Table): boolean => {
  const fromClauses = columnClauses(from.sql);
  const toClauses = columnClauses(to.sql);
  for (const column of from.columns) {
    const key = asciiLower(column.name);
    if (!to.columns.some((next) => asciiLower(next.name) === key)) {
      continue;
    }
    const left = fromClauses.get(key);
    const right = toClauses.get(key);
    if (left === undefined || right === undefined) {
      return true;
    }
    if (normalizeSqlFragment(left) !== normalizeSqlFragment(right)) {
      return true;
    }
  }
  for (const key of fromClauses.keys()) {
    if (
      !toClauses.has(key) &&
      !from.columns.some((column) => asciiLower(column.name) === key)
    ) {
      return true;
    }
  }
  return false;
};

const tableDefinitionChangedBeyondHandledDiffs = (
  from: Table,
  to: Table
): boolean => {
  if (normalizeSqlFragment(from.sql) === normalizeSqlFragment(to.sql)) {
    return false;
  }

  const addedColumns = new Set(
    to.columns
      .filter(
        (column) =>
          !from.columns.some(
            (previous) => asciiLower(previous.name) === asciiLower(column.name)
          )
      )
      .map((column) => asciiLower(column.name))
  );
  const fromClauses = columnClauses(from.sql);
  const toClauses = columnClauses(to.sql);
  for (const key of toClauses.keys()) {
    if (!fromClauses.has(key)) {
      addedColumns.add(key);
    }
  }

  const remainingForeignKeys = (table: Table): ForeignKey[] =>
    table.foreignKeys.filter((fk) => !addedColumns.has(asciiLower(fk.from)));
  if (!foreignKeysEqual(remainingForeignKeys(from), remainingForeignKeys(to))) {
    return true;
  }
  if (!implicitIndexesEqual(from, to)) {
    const addedInlineUnique = [...addedColumns].some((name) =>
      columnHasInlineUnique(to, name)
    );
    if (!addedInlineUnique) {
      return true;
    }
  }

  const checksOutsideAddedColumns = (table: Table): string[] => {
    const clauses = columnClauses(table.sql);
    const addedChecks = new Set(
      [...addedColumns].flatMap((name) =>
        extractCheckClauses(clauses.get(name) ?? "")
      )
    );
    return extractCheckClauses(table.sql).filter(
      (clause) => !addedChecks.has(clause)
    );
  };
  const fromChecks = checksOutsideAddedColumns(from);
  const toChecks = checksOutsideAddedColumns(to);
  if (
    fromChecks.length !== toChecks.length ||
    fromChecks.some((clause, index) => clause !== toChecks[index])
  ) {
    return true;
  }
  if (tableOptionsKey(from.sql) !== tableOptionsKey(to.sql)) {
    return true;
  }
  if (!existingColumnsAreAppendPrefix(from, to)) {
    return true;
  }
  if (sharedColumnClausesChanged(from, to)) {
    return true;
  }

  const fromConstraints = tableClauses(from.sql).constraints.toSorted();
  const toConstraints = tableClauses(to.sql).constraints.toSorted();
  if (
    fromConstraints.length !== toConstraints.length ||
    fromConstraints.some((clause, index) => clause !== toConstraints[index])
  ) {
    return true;
  }

  for (const [key, clause] of fromClauses) {
    const next = toClauses.get(key);
    if (!next) {
      continue;
    }
    if (normalizeSqlFragment(clause) !== normalizeSqlFragment(next)) {
      return true;
    }
  }

  return false;
};

export const diffSchemas = (from: Schema, to: Schema): MigrationResult => {
  const steps: MigrationStep[] = [];
  const virtualNames = [
    ...virtualTableNames(from.tables),
    ...virtualTableNames(to.tables),
  ];
  const visible = (tables: Table[]): Table[] =>
    tables.filter((table) => !isShadowTable(table, virtualNames));
  const fromVisible = visible(from.tables);
  const toVisible = visible(to.tables);
  const fromTables = indexByName(fromVisible);
  const toTables = indexByName(toVisible);
  const replacedViews = replacedViewNames(from.views, to.views);

  const removedTables = sortTablesTopologically(
    fromVisible.filter((table) => !toTables.has(asciiLower(table.name)))
  ).toReversed();
  const addedTables = sortTablesTopologically(
    toVisible.filter((table) => !fromTables.has(asciiLower(table.name)))
  );
  const removedTableNames = new Set(
    removedTables.map((table) => asciiLower(table.name))
  );

  steps.push(
    ...emitTriggerDrops(
      from.triggers.filter(
        (trigger) => !removedTableNames.has(asciiLower(trigger.table))
      ),
      to.triggers
    ),
    ...emitViewDrops(from.views, to.views)
  );

  for (const table of removedTables) {
    if (isVirtualTableSql(table.sql)) {
      steps.push(
        manualStep(`virtual table ${table.name} must be dropped manually`)
      );
    }
    steps.push(destructiveStep(`DROP TABLE ${quoteIdent(table.name)};`));
  }

  const indexDrops: MigrationStep[] = [];
  const indexCreates: MigrationStep[] = [];
  const survivingTableSteps: MigrationStep[] = [];

  for (const toTable of toVisible) {
    const fromTable = fromTables.get(asciiLower(toTable.name));
    if (!fromTable) {
      continue;
    }
    if (isVirtualTableSql(fromTable.sql) || isVirtualTableSql(toTable.sql)) {
      if (!sqlEquals(fromTable.sql, toTable.sql)) {
        survivingTableSteps.push(
          manualStep(
            `${toTable.name} is a virtual table whose definition changed`
          )
        );
      }
      continue;
    }
    const addedColumnNames = new Set(
      toTable.columns
        .filter(
          (column) =>
            !fromTable.columns.some(
              (previous) =>
                asciiLower(previous.name) === asciiLower(column.name)
            )
        )
        .map((column) => asciiLower(column.name))
    );
    const remainingForeignKeys = (table: Table): ForeignKey[] =>
      table.foreignKeys.filter(
        (fk) => !addedColumnNames.has(asciiLower(fk.from))
      );
    if (
      !foreignKeysEqual(
        remainingForeignKeys(fromTable),
        remainingForeignKeys(toTable)
      )
    ) {
      survivingTableSteps.push(
        manualStep(`${toTable.name} foreign keys changed; table rebuild needed`)
      );
    }
    if (!existingColumnsAreAppendPrefix(fromTable, toTable)) {
      survivingTableSteps.push(
        manualStep(`${toTable.name} column order changed; table rebuild needed`)
      );
    }
    const columnChanges = emitColumnChanges(fromTable, toTable);
    survivingTableSteps.push(...columnChanges.steps);
    const indexChanges = collectIndexChanges(
      fromTable,
      toTable,
      columnChanges.unavailable
    );
    indexDrops.push(...indexChanges.drops);
    indexCreates.push(...indexChanges.creates);
    if (tableDefinitionChangedBeyondHandledDiffs(fromTable, toTable)) {
      survivingTableSteps.push(
        manualStep(
          `${toTable.name} table definition changed beyond columns and foreign keys`
        )
      );
    }
  }

  const occupiedIndexes = removedTables.flatMap((table) =>
    explicitIndexes(table)
  );
  const pendingCreates = [
    ...indexCreates,
    ...addedTables.flatMap((table) => emitCreateTable(table)),
  ];
  const releasedIndexDrops = occupiedIndexes.flatMap((index) => {
    const needed = pendingCreates.some((step) => {
      if (step.kind !== "sql") {
        return false;
      }
      const created = createdIndexName(step.sql);
      return created !== null && asciiLower(created) === asciiLower(index.name);
    });
    return needed ? [sqlStep(`DROP INDEX ${quoteIdent(index.name)};`)] : [];
  });

  steps.push(...indexDrops, ...releasedIndexDrops);

  for (const table of addedTables) {
    steps.push(...emitCreateTable(table));
  }

  steps.push(...survivingTableSteps, ...indexCreates);

  const occupiedTableNames = new Set(
    removedTables.map((table) => asciiLower(table.name))
  );
  const viewCreates = emitViewCreates(from.views, to.views).map((step) => {
    const created = to.views.find((view) => {
      const fromView = from.views.find(
        (previous) => asciiLower(previous.name) === asciiLower(view.name)
      );
      return (
        (!fromView || !sqlEquals(fromView.sql, view.sql)) &&
        step.sql.trim() === `${view.sql};`
      );
    });
    if (created && occupiedTableNames.has(asciiLower(created.name))) {
      return manualStep(
        `view ${created.name} cannot be created until table ${created.name} is dropped`
      );
    }
    return step;
  });
  steps.push(
    ...viewCreates,
    ...emitTriggerCreates(from.triggers, to.triggers, replacedViews)
  );

  const complete = steps.every(
    (step) => step.kind === "sql" || step.kind === "comment"
  );
  return { steps, complete };
};

const commentEveryLine = (text: string, firstPrefix: string): string =>
  text
    .split(/\r\n|\n|\r/u)
    .map((line, index) => `${index === 0 ? firstPrefix : "-- "}${line}`)
    .join("\n");

export const renderMigration = (result: MigrationResult): string => {
  if (result.steps.length === 0) {
    return "";
  }
  return `${result.steps
    .map((step) => {
      switch (step.kind) {
        case "sql": {
          return step.sql;
        }
        case "comment": {
          return commentEveryLine(step.sql, "-- ");
        }
        case "manual": {
          return commentEveryLine(step.sql, "-- MANUAL MIGRATION REQUIRED: ");
        }
        case "destructive": {
          return commentEveryLine(step.sql, "-- ");
        }
        default: {
          const exhaustive: never = step.kind;
          return exhaustive;
        }
      }
    })
    .join("\n")}\n`;
};
