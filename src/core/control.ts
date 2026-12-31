import type { GroupConfig } from '../config/groups.js';
import type { GuardRepository } from '../db/repository.js';
import type { GroupRow } from '../db/schema.js';

export const GLOBAL_PAUSED_KEY = 'global_paused';
export const AUDIT_MODE_KEY = 'audit_mode';

function parseToggle(raw?: string): boolean | undefined {
  if (!raw) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'on' || normalized === 'true' || normalized === '1') return true;
  if (normalized === 'off' || normalized === 'false' || normalized === '0') return false;
  return undefined;
}

export class ControlService {
  constructor(
    private readonly repo: GuardRepository,
    private readonly defaultAuditMode: boolean,
    private readonly groupConfigs: readonly GroupConfig[]
  ) {}

  async isGlobalPaused(): Promise<boolean> {
    const val = await this.repo.getState(GLOBAL_PAUSED_KEY);
    return val === 'true';
  }

  async setGlobalPaused(paused: boolean, now = Date.now()): Promise<void> {
    await this.repo.setState(GLOBAL_PAUSED_KEY, paused ? 'true' : 'false', now);
  }

  async isAuditMode(): Promise<boolean> {
    const val = await this.repo.getState(AUDIT_MODE_KEY);
    if (val === 'true') return true;
    if (val === 'false') return false;
    return this.defaultAuditMode;
  }

  async setAuditMode(enabled: boolean, now = Date.now()): Promise<void> {
    await this.repo.setState(AUDIT_MODE_KEY, enabled ? 'true' : 'false', now);
  }

  async handleCommand(rawText: string, now = Date.now()): Promise<string | undefined> {
    const trimmed = rawText.trim();
    const parts = trimmed.split(/\s+/);
    const prefix = (parts[0] ?? '').toLowerCase();

    // Leave non-!guard Note-to-Self messages completely untouched.
    if (prefix !== '!guard') {
      return undefined;
    }

    const sub = (parts[1] ?? 'help').toLowerCase();
    const args = parts.slice(2);

    switch (sub) {
      case 'help':
        return this.formatHelp();
      case 'status':
        return this.handleStatus();
      case 'groups':
        return this.handleGroups();
      case 'pause':
        return this.handlePause(args, now);
      case 'resume':
        return this.handleResume(args, now);
      case 'dryrun':
        return this.handleDryRun(args, now);
      case 'audit':
        return this.handleAudit(args, now);
      default:
        return [
          `Unknown subcommand "${sub}".`,
          'Use `!guard help` to list available commands.',
        ].join('\n');
    }
  }

  private formatHelp(): string {
    return [
      '*Heimdall commands:*',
      '• `!guard status` — show global guard state and event counts',
      '• `!guard groups` — list whitelisted groups, pause/dry-run flags, and rules',
      '• `!guard pause [group]` — pause guard globally or for one group',
      '• `!guard resume [group]` — resume guard globally or for one group',
      '• `!guard dryrun <group> <on|off>` — toggle per-group dry-run mode',
      '• `!guard audit <on|off>` — toggle global audit mode',
      '• `!guard help` — show this help message',
    ].join('\n');
  }

  private async handleStatus(): Promise<string> {
    const [globalPaused, auditMode, dbGroups, countRows] = await Promise.all([
      this.isGlobalPaused(),
      this.isAuditMode(),
      this.repo.listGroups(),
      this.repo.getEventCountsByGroup(),
    ]);

    const enabledCount = dbGroups.filter((g) => g.enabled).length;
    const pausedCount = dbGroups.filter((g) => g.paused).length;
    const dryRunCount = dbGroups.filter((g) => g.dryRun).length;

    let deletedTotal = 0;
    let dryRunEventsTotal = 0;
    let auditEventsTotal = 0;
    for (const row of countRows) {
      if (row.action === 'deleted') deletedTotal += row.total;
      else if (row.action === 'dry_run') dryRunEventsTotal += row.total;
      else if (row.action === 'audit_only') auditEventsTotal += row.total;
    }

    return [
      `*Heimdall Status:* ${globalPaused ? 'PAUSED (global)' : 'ACTIVE'}`,
      `• Audit Mode: ${auditMode ? 'ON (no deletes/strikes)' : 'OFF (enforcing)'}`,
      `• Groups: ${enabledCount}/${dbGroups.length} enabled, ${pausedCount} paused, ${dryRunCount} dry-run`,
      `• Events: ${deletedTotal} deleted, ${dryRunEventsTotal} dry-run, ${auditEventsTotal} audit-only`,
    ].join('\n');
  }

  private async handleGroups(): Promise<string> {
    const dbGroups = await this.repo.listGroups();
    if (dbGroups.length === 0) {
      return 'No groups configured.';
    }

    const lines = [`*Whitelisted Groups (${dbGroups.length}):*`];
    for (const g of dbGroups) {
      const cfg = this.groupConfigs.find((c) => c.id === g.id);
      const flags = [
        g.enabled ? 'enabled' : 'disabled',
        g.paused ? 'paused' : 'active',
        g.dryRun ? 'dry-run' : 'enforce',
      ].join(', ');
      const activeRules = cfg
        ? [
            cfg.rules.blockViewOnce ? 'VO' : null,
            cfg.rules.blockPtvVideoNote ? 'PTV' : null,
            cfg.rules.blockAudioStickers ? 'AudioStk' : null,
            cfg.rules.blockAudioMessages ? 'Audio' : null,
            cfg.rules.blockShortVideoWithAudioSec > 0
              ? `ShortVid<=${cfg.rules.blockShortVideoWithAudioSec}s`
              : null,
            cfg.rules.auditUnknownStickers ? 'AuditStk' : null,
          ]
            .filter((r): r is string => Boolean(r))
            .join('|') || 'none'
        : 'none';
      lines.push(`• *${g.displayName}* (\`${g.id}\`): [${flags}] rules=${activeRules}`);
    }
    return lines.join('\n');
  }

  private async handlePause(args: string[], now: number): Promise<string> {
    if (args.length === 0) {
      await this.setGlobalPaused(true, now);
      return 'Heimdall paused globally. Use `!guard resume` to re-enable.';
    }

    const query = args.join(' ');
    const found = await this.findGroup(query);
    if (found.ambiguous) {
      return `Multiple groups match "${query}". Specify exact group id: ${found.matches.map((g) => `\`${g.id}\``).join(', ')}`;
    }
    if (!found.group) {
      return `Group "${query}" not found.`;
    }

    await this.repo.setGroupPaused(found.group.id, true, now);
    return `Paused guard for *${found.group.displayName}* (\`${found.group.id}\`).`;
  }

  private async handleResume(args: string[], now: number): Promise<string> {
    if (args.length === 0) {
      await this.setGlobalPaused(false, now);
      return 'Heimdall resumed globally.';
    }

    const query = args.join(' ');
    const found = await this.findGroup(query);
    if (found.ambiguous) {
      return `Multiple groups match "${query}". Specify exact group id: ${found.matches.map((g) => `\`${g.id}\``).join(', ')}`;
    }
    if (!found.group) {
      return `Group "${query}" not found.`;
    }

    await this.repo.setGroupPaused(found.group.id, false, now);
    return `Resumed guard for *${found.group.displayName}* (\`${found.group.id}\`).`;
  }

  private async handleDryRun(args: string[], now: number): Promise<string> {
    if (args.length < 2) {
      return 'Usage: `!guard dryrun <group> <on|off>`';
    }

    const toggle = parseToggle(args[args.length - 1]);
    if (toggle === undefined) {
      return `Invalid toggle "${args[args.length - 1]}". Use \`on\` or \`off\`.`;
    }

    const query = args.slice(0, -1).join(' ');
    const found = await this.findGroup(query);
    if (found.ambiguous) {
      return `Multiple groups match "${query}". Specify exact group id: ${found.matches.map((g) => `\`${g.id}\``).join(', ')}`;
    }
    if (!found.group) {
      return `Group "${query}" not found.`;
    }

    await this.repo.setGroupDryRun(found.group.id, toggle, now);
    return `Dry-run for *${found.group.displayName}* (\`${found.group.id}\`) set to *${toggle ? 'ON' : 'OFF'}*.`;
  }

  private async handleAudit(args: string[], now: number): Promise<string> {
    const toggle = parseToggle(args[0]);
    if (toggle === undefined) {
      const current = await this.isAuditMode();
      return `Global audit mode is currently *${current ? 'ON' : 'OFF'}*. Usage: \`!guard audit <on|off>\``;
    }

    await this.setAuditMode(toggle, now);
    return `Global audit mode set to *${toggle ? 'ON (no deletes/strikes)' : 'OFF (enforcing)'}*.`;
  }

  private async findGroup(
    query: string
  ): Promise<{ group?: GroupRow; ambiguous: boolean; matches: GroupRow[] }> {
    const normalized = query.trim().toLowerCase();
    const dbGroups = await this.repo.listGroups();

    const exactId = dbGroups.find((g) => g.id.toLowerCase() === normalized);
    if (exactId) return { group: exactId, ambiguous: false, matches: [exactId] };

    const exactName = dbGroups.find((g) => g.displayName.toLowerCase() === normalized);
    if (exactName) return { group: exactName, ambiguous: false, matches: [exactName] };

    const partial = dbGroups.filter(
      (g) =>
        g.id.toLowerCase().includes(normalized) ||
        g.displayName.toLowerCase().includes(normalized)
    );
    if (partial.length === 1) {
      return { group: partial[0], ambiguous: false, matches: partial };
    }
    if (partial.length > 1) {
      return { ambiguous: true, matches: partial };
    }
    return { ambiguous: false, matches: [] };
  }
}
