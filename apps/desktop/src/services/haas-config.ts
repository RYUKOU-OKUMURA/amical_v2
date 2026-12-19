import { accessSync, constants, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { AppError, ErrorCodes } from "../types/error";

export interface HaasConfig {
  binaryPath?: string;
  modelPath?: string;
  mode?: "verbatim" | "intended";
}

export function validateHaasConfig(config: HaasConfig) {
  const { binaryPath, modelPath, mode = "verbatim" } = config;
  function check(path: string | undefined, label: string, permission: number) {
    try {
      if (!path || !isAbsolute(path) || !statSync(path).isFile())
        throw new Error("Absolute file path required");
      accessSync(path, permission);
      return path;
    } catch (error) {
      throw new AppError(`Haas ${label}: ${error}`, ErrorCodes.MODEL_MISSING);
    }
  }
  return {
    binaryPath: check(binaryPath, "executable", constants.X_OK),
    modelPath: check(modelPath, "model", constants.R_OK),
    mode,
  };
}
