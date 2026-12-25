import crypto from 'crypto';
import {
  updateExecutiveMemoryStatus,
  type MemoryState,
} from './executive-memory-store';

export const OWNERSHIP = Object.freeze({
  Queen:             ['taskSpec'],
  Planner:           ['planner'],
  Architect:         ['architect'],
  System:            ['system'],
  Designer:          ['designer'],
  Blueprinter:       ['blueprinter'],
  Coder:             ['coder'],
  Debugger:          ['debugger'],
  Security:          ['security'],
  Reviewer:          ['reviewer'],
  Tester:            ['tester'],
});

function getNestedValue(obj: any, path: string): any {
  if (!obj || typeof obj !== 'object') return undefined;
  const parts = path.split('.');
  let curr = obj;
  for (const part of parts) {
    if (curr && typeof curr === 'object' && part in curr) {
      curr = curr[part];
    } else {
      return undefined;
    }
  }
  return curr;
}

function setNestedValue(obj: any, path: string, value: any): void {
  const parts = path.split('.');
  let curr = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i];
    if (!curr[part] || typeof curr[part] !== 'object') {
      curr[part] = {};
    }
    curr = curr[part];
  }
  curr[parts[parts.length - 1]] = value;
}

export class StageLedger {
  private conversationId: string;
  private state: MemoryState;

  constructor(conversationId: string, initialState: MemoryState) {
    this.conversationId = conversationId;
    this.state = initialState;
    if (!this.state.fileStateHistory) {
      this.state.fileStateHistory = {};
    }
  }

  getState(): MemoryState {
    return this.state;
  }

  read(field: keyof MemoryState): any {
    return this.state[field];
  }

  query(agentName: string, queryParams: { fromAgent: string; select: string[] }): any {
    const { fromAgent, select } = queryParams;

    // Find the field owned by fromAgent in the OWNERSHIP mapping
    const ownedField = (OWNERSHIP as any)[fromAgent]?.[0];
    if (!ownedField) {
      return null;
    }

    const data = (this.state as any)[ownedField];
    if (!data) return null;

    // Isolate context to only selected keys
    const result: Record<string, any> = {};
    for (const key of select) {
      if (key in data) {
        result[key] = data[key];
      } else if (key.includes('.')) {
        const val = getNestedValue(data, key);
        if (val !== undefined) {
          setNestedValue(result, key, val);
        }
      }
    }
    return result;
  }

  async write(agentName: string, field: string, value: any): Promise<void> {
    // 1. Verify Strict Ownership
    const allowed = (OWNERSHIP as any)[agentName];
    if (!allowed || !allowed.includes(field)) {
      throw new Error(
        `DriftEvent: Agent "${agentName}" is not allowed to directly mutate field "${field}". Allowed: ${JSON.stringify(allowed)}`
      );
    }

    // 2. Perform modification
    (this.state as any)[field] = value;

    // 3. Oscillation check (prevent loops on coder / debugger file outputs)
    if (field === 'coder' && value && typeof value === 'object') {
      if (!this.state.fileStateHistory) {
        this.state.fileStateHistory = {};
      }
      for (const filepath of Object.keys(value)) {
        const rawVal = value[filepath];
        const contentStr = typeof rawVal === 'string' ? rawVal : (rawVal?.content ?? '');
        const normalizedStr = contentStr
          .replace(/\/\*[\s\S]*?\*\/|\/\/.*/g, '')
          .replace(/\s+/g, '');
        const hash = crypto.createHash('md5').update(normalizedStr || contentStr).digest('hex');

        // If the file content is exactly the same as the last written state, skip history check
        if (this.state.hashes[filepath] === hash) {
          continue;
        }

        if (!this.state.fileStateHistory[filepath]) {
          this.state.fileStateHistory[filepath] = [];
        }

        const history = this.state.fileStateHistory[filepath];
        if (history.includes(hash)) {
          throw new Error(
            `Oscillation detected: File "${filepath}" has returned to an identical state. Aborting compilation to prevent infinite loops.`
          );
        }

        history.push(hash);
        this.state.hashes[filepath] = hash;
      }
    }
  }

  async invalidate(agentNames: string[]): Promise<void> {
    this.state.invalidated = Array.from(new Set([...this.state.invalidated, ...agentNames]));
    for (const name of agentNames) {
      await updateExecutiveMemoryStatus(this.conversationId, name, 'INVALIDATED');
    }
  }

  async clearInvalidation(agentName: string): Promise<void> {
    this.state.invalidated = this.state.invalidated.filter((name) => name !== agentName);
    await updateExecutiveMemoryStatus(this.conversationId, agentName, 'ACTIVE');
  }

  async logDecision(decision: any): Promise<void> {
    console.log('[EM:Decision]', JSON.stringify({ ...decision, conversationId: this.conversationId }));
  }
}
