import chalk from "chalk";

export interface LoggerOptions {
  quiet?: boolean;
  verbose?: boolean;
}

export class Logger {
  private readonly options: LoggerOptions;

  constructor(options: LoggerOptions = {}) {
    this.options = options;
  }

  info(message: string): void {
    if (!this.options.quiet) {
      console.error(chalk.blue(message));
    }
  }

  success(message: string): void {
    if (!this.options.quiet) {
      console.error(chalk.green(message));
    }
  }

  warn(message: string): void {
    if (!this.options.quiet) {
      console.error(chalk.yellow("Warning:"), message);
    }
  }

  verbose(message: string): void {
    if (this.options.verbose && !this.options.quiet) {
      console.error(chalk.gray(message));
    }
  }
}
