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

const normalizeSql = (sql: string): string =>
	sql.trim().replaceAll(/\s+/gu, " ");

const explicitIndexes = (table: Table): Index[] =>
	table.indexes.filter((index) => index.origin === "c");

const columnIsUnique = (table: Table, columnName: string): boolean =>
	table.indexes.some(
		(index) =>
			index.unique &&
			index.columns.length === 1 &&
			asciiLower(index.columns[0] ?? "") === asciiLower(columnName),
	);

const columnsEqual = (left: Column, right: Column): boolean =>
	left.name === right.name &&
	left.type === right.type &&
	left.notnull === right.notnull &&
	left.dflt_value === right.dflt_value &&
	left.pk === right.pk;

const foreignKeyKey = (fk: ForeignKey): string =>
	[
		asciiLower(fk.table),
		asciiLower(fk.from),
		asciiLower(fk.to),
		fk.on_update,
		fk.on_delete,
		fk.match,
	].join("|");

const foreignKeysEqual = (left: ForeignKey[], right: ForeignKey[]): boolean => {
	const leftKeys = left.map(foreignKeyKey).toSorted();
	const rightKeys = right.map(foreignKeyKey).toSorted();
	return (
		leftKeys.length === rightKeys.length &&
		leftKeys.every((key, index) => key === rightKeys[index])
	);
};

const addColumnSql = (tableName: string, column: Column): string => {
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

const canAddColumn = (table: Table, column: Column): boolean => {
	if (column.pk !== 0) {
		return false;
	}
	if (columnIsUnique(table, column.name)) {
		return false;
	}
	if (column.notnull !== 0 && column.dflt_value === null) {
		return false;
	}
	return true;
};

const sortTablesTopologically = (tables: Table[]): Table[] => {
	const tableMap = new Map(
		tables.map((table) => [asciiLower(table.name), table]),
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

const emitCreateTable = (table: Table): MigrationStep[] => {
	if (isVirtualTableSql(table.sql)) {
		return [
			commentStep(
				`Virtual table (not emitted as executable SQL): ${table.name}`,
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

const emitIndexChanges = (from: Table, to: Table): MigrationStep[] => {
	const steps: MigrationStep[] = [];
	const fromIndexes = indexByName(explicitIndexes(from));
	const toIndexes = indexByName(explicitIndexes(to));

	for (const [key, index] of fromIndexes) {
		const next = toIndexes.get(key);
		if (!next) {
			steps.push(sqlStep(`DROP INDEX ${quoteIdent(index.name)};`));
			continue;
		}
		if (normalizeSql(index.sql ?? "") !== normalizeSql(next.sql ?? "")) {
			steps.push(sqlStep(`DROP INDEX ${quoteIdent(index.name)};`));
			if (next.sql) {
				steps.push(sqlStep(`${next.sql};`));
			}
		}
	}

	for (const [key, index] of toIndexes) {
		if (!fromIndexes.has(key) && index.sql) {
			steps.push(sqlStep(`${index.sql};`));
		}
	}
	return steps;
};

const emitColumnChanges = (from: Table, to: Table): MigrationStep[] => {
	const steps: MigrationStep[] = [];
	const fromColumns = indexByName(from.columns);
	const toColumns = indexByName(to.columns);

	for (const [key, column] of toColumns) {
		const previous = fromColumns.get(key);
		if (!previous) {
			if (canAddColumn(to, column)) {
				steps.push(sqlStep(addColumnSql(to.name, column)));
			} else {
				steps.push(
					manualStep(
						`${to.name}.${column.name} cannot be added with ALTER TABLE ADD COLUMN`,
					),
				);
			}
			continue;
		}
		if (!columnsEqual(previous, column)) {
			steps.push(
				manualStep(
					`${to.name}.${column.name} changed (${previous.type} -> ${column.type}); table rebuild needed`,
				),
			);
		}
	}

	for (const [key, column] of fromColumns) {
		if (!toColumns.has(key)) {
			steps.push(
				destructiveStep(
					`ALTER TABLE ${quoteIdent(from.name)} DROP COLUMN ${quoteIdent(column.name)};`,
				),
			);
		}
	}

	return steps;
};

const emitViewDrops = (from: View[], to: View[]): MigrationStep[] => {
	const steps: MigrationStep[] = [];
	const toViews = indexByName(to);
	for (const view of from) {
		const next = toViews.get(asciiLower(view.name));
		if (!next || normalizeSql(view.sql) !== normalizeSql(next.sql)) {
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
		if (!previous || normalizeSql(previous.sql) !== normalizeSql(view.sql)) {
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
		if (!next || normalizeSql(trigger.sql) !== normalizeSql(next.sql)) {
			steps.push(sqlStep(`DROP TRIGGER ${quoteIdent(trigger.name)};`));
		}
	}
	return steps;
};

const emitTriggerCreates = (
	from: Trigger[],
	to: Trigger[],
): MigrationStep[] => {
	const steps: MigrationStep[] = [];
	const fromTriggers = indexByName(from);
	for (const trigger of to) {
		const previous = fromTriggers.get(asciiLower(trigger.name));
		if (!previous || normalizeSql(previous.sql) !== normalizeSql(trigger.sql)) {
			steps.push(sqlStep(`${trigger.sql};`));
		}
	}
	return steps;
};

export const diffSchemas = (from: Schema, to: Schema): MigrationResult => {
	const steps: MigrationStep[] = [];
	const fromTables = indexByName(from.tables);
	const toTables = indexByName(to.tables);

	const removedTables = from.tables.filter(
		(table) => !toTables.has(asciiLower(table.name)),
	);
	const addedTables = sortTablesTopologically(
		to.tables.filter((table) => !fromTables.has(asciiLower(table.name))),
	);

	steps.push(
		...emitTriggerDrops(from.triggers, to.triggers),
		...emitViewDrops(from.views, to.views),
	);

	for (const table of removedTables) {
		steps.push(destructiveStep(`DROP TABLE ${quoteIdent(table.name)};`));
	}

	for (const table of addedTables) {
		steps.push(...emitCreateTable(table));
	}

	for (const toTable of to.tables) {
		const fromTable = fromTables.get(asciiLower(toTable.name));
		if (!fromTable) {
			continue;
		}
		if (isVirtualTableSql(fromTable.sql) || isVirtualTableSql(toTable.sql)) {
			if (normalizeSql(fromTable.sql) !== normalizeSql(toTable.sql)) {
				steps.push(
					manualStep(
						`${toTable.name} is a virtual table whose definition changed`,
					),
				);
			}
			continue;
		}
		if (!foreignKeysEqual(fromTable.foreignKeys, toTable.foreignKeys)) {
			steps.push(
				manualStep(
					`${toTable.name} foreign keys changed; table rebuild needed`,
				),
			);
		}
		steps.push(
			...emitColumnChanges(fromTable, toTable),
			...emitIndexChanges(fromTable, toTable),
		);
		if (
			normalizeSql(fromTable.sql) !== normalizeSql(toTable.sql) &&
			fromTable.columns.length === toTable.columns.length &&
			fromTable.columns.every((column, index) => {
				const next = toTable.columns[index];
				return next !== undefined && columnsEqual(column, next);
			}) &&
			foreignKeysEqual(fromTable.foreignKeys, toTable.foreignKeys)
		) {
			steps.push(
				manualStep(
					`${toTable.name} table definition changed beyond columns and foreign keys`,
				),
			);
		}
	}

	steps.push(
		...emitViewCreates(from.views, to.views),
		...emitTriggerCreates(from.triggers, to.triggers),
	);

	const complete = steps.every(
		(step) => step.kind === "sql" || step.kind === "comment",
	);
	return { steps, complete };
};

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
					return `-- ${step.sql}`;
				}
				case "manual": {
					return `-- MANUAL MIGRATION REQUIRED: ${step.sql}`;
				}
				case "destructive": {
					return `-- ${step.sql}`;
				}
				default: {
					const exhaustive: never = step.kind;
					return exhaustive;
				}
			}
		})
		.join("\n")}\n`;
};
