import chalk from "chalk";

export type CliExitCode = 1 | 2 | 3;

export class CliError extends Error {
  readonly code: CliExitCode;

  constructor(message: string, code: CliExitCode) {
    super(message);
    this.name = "CliError";
    this.code = code;
  }
}

export const connectionError = (message: string): CliError =>
  new CliError(message, 1);

export const invalidArgsError = (message: string): CliError =>
  new CliError(message, 2);

export const notFoundError = (message: string): CliError =>
  new CliError(message, 3);

export const handleError = (error: unknown): never => {
  if (error instanceof CliError) {
    console.error(chalk.red("Error:"), error.message);
    process.exit(error.code);
  }
  const message =
    error && typeof error === "object" && "message" in error
      ? String(error.message)
      : String(error);
  console.error(chalk.red("Error:"), message);
  process.exit(1);
};
