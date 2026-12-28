import { readSync } from "node:fs";
import { homedir } from "node:os";
import { isatty } from "node:tty";
import { isEvidenceVersion, maxExecutableEvidence, providerIds } from "../domain/model";
import type { Evidence, ExecutableEvidence, InstallationEvidence, ProviderId } from "../domain/model";
import { metadata, object, read } from "./plugin-files";
import { parseVendorEvidence } from "./vendor-plugins";

const maxInput = 512 * 1024;

export class EvidenceError extends Error {
  constructor(readonly code: "EVIDENCE_INVALID" | "EVIDENCE_SOURCE_CONFLICT") {
    super(code);
  }
}

function parseInstallations(value: unknown): InstallationEvidence[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > providerIds.length) {
    throw new EvidenceError("EVIDENCE_INVALID");
  }
  const seen = new Set<ProviderId>();
  return value.map((entry: unknown) => {
    const row = object(entry);
    const provider = providerIds.find((id) => id === row?.provider);
    if (!row || !provider || seen.has(provider) ||
      Object.keys(row).some((key) => !["provider", "executableVersion", "receiptVersion", "pending"].includes(key))) {
      throw new EvidenceError("EVIDENCE_INVALID");
    }

    const { executableVersion, receiptVersion, pending } = row;
    if ((executableVersion !== undefined && !isEvidenceVersion(executableVersion)) ||
      (receiptVersion !== undefined && !isEvidenceVersion(receiptVersion)) ||
      (pending !== undefined && typeof pending !== "boolean") ||
      (executableVersion === undefined && receiptVersion === undefined && pending === undefined)) {
      throw new EvidenceError("EVIDENCE_INVALID");
    }
    seen.add(provider);
    return {
      provider,
      ...(executableVersion !== undefined ? { executableVersion } : {}),
      ...(receiptVersion !== undefined ? { receiptVersion } : {}),
      ...(pending !== undefined ? { pending } : {}),
    };
  });
}

function parseExecutables(value: unknown): ExecutableEvidence[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > maxExecutableEvidence) {
    throw new EvidenceError("EVIDENCE_INVALID");
  }
  const seen = new Set<string>();
  return value.map((entry: unknown) => {
    const row = object(entry);
    const provider = providerIds.find((id) => id === row?.provider);
    if (!row || !provider || typeof row.candidateId !== "string" ||
        !/^[a-f0-9]{64}(?![\s\S])/.test(row.candidateId) || seen.has(row.candidateId) ||
        !isEvidenceVersion(row.version) ||
        Object.keys(row).some((key) => !["provider", "candidateId", "version"].includes(key))) {
      throw new EvidenceError("EVIDENCE_INVALID");
    }
    seen.add(row.candidateId);
    return { provider, candidateId: row.candidateId, version: row.version };
  });
}

function readStdin(): Evidence {
  try {
    if (isatty(0)) throw new EvidenceError("EVIDENCE_INVALID");
    const bytes = Buffer.alloc(maxInput + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(0, bytes, offset, bytes.length - offset, null);
      if (count === 0) break;
      offset += count;
    }
    if (offset === 0 || offset > maxInput) throw new EvidenceError("EVIDENCE_INVALID");

    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, offset));
    const value = object(JSON.parse(text));
    if (value?.schemaVersion !== 1 ||
      Object.keys(value).some((key) => !["schemaVersion", "installations", "vendorPlugins", "executables"].includes(key))) {
      throw new EvidenceError("EVIDENCE_INVALID");
    }
    const installations = Object.hasOwn(value, "installations") ? parseInstallations(value.installations) : undefined;
    const vendorPlugins = Object.hasOwn(value, "vendorPlugins") ? parseVendorEvidence(value.vendorPlugins) : undefined;
    const executables = Object.hasOwn(value, "executables") ? parseExecutables(value.executables) : undefined;
    const directProviders = new Set(installations?.filter((row) => row.executableVersion !== undefined).map((row) => row.provider));
    if (vendorPlugins === null || (!installations && !vendorPlugins && !executables) ||
      executables?.some((row) => directProviders.has(row.provider))) throw new EvidenceError("EVIDENCE_INVALID");
    return {
      ...(installations ? { installations } : {}),
      ...(vendorPlugins ? { vendorPlugins } : {}),
      ...(executables ? { executables } : {}),
    };
  } catch {
    throw new EvidenceError("EVIDENCE_INVALID");
  }
}

function managerEvidence(home: string): InstallationEvidence {
  const evidence: InstallationEvidence = { provider: "omx", manager: true };
  const receipt = metadata(home, ".codex/.omx/harnessctl-receipt.json");
  const version = receipt.data?.omx;
  if (isEvidenceVersion(version)) {
    evidence.receiptVersion = version;
    evidence.receiptSource = "manager";
  }
  try {
    const marker = read(home, ".local/state/harnessctl/incomplete");
    if (marker.byteLength >= 3 && marker.byteLength <= 4 &&
      marker[0] === 0x6f && marker[1] === 0x6d && marker[2] === 0x78 &&
      (marker.byteLength === 3 || marker[3] === 0x0a)) {
      evidence.pending = true;
      evidence.pendingSource = "manager";
    }
  } catch {
    // The marker is unobserved if it cannot be read safely.
  }
  return evidence;
}

export function readEvidence(flags: ReadonlySet<string>): Evidence | undefined {
  const supplied = flags.has("--evidence-stdin") ? readStdin() : undefined;
  if (!flags.has("--harnessctl-readonly")) return supplied;

  const manager = managerEvidence(homedir());
  const installations = supplied?.installations ?? [];
  const input = installations.find((row) => row.provider === "omx");
  if ((manager.receiptVersion !== undefined && input?.receiptVersion !== undefined) ||
      (manager.pending !== undefined && input?.pending !== undefined)) {
    throw new EvidenceError("EVIDENCE_SOURCE_CONFLICT");
  }
  return {
    ...supplied,
    installations: [...installations.filter((row) => row.provider !== "omx"), { ...input, ...manager }],
  };
}
