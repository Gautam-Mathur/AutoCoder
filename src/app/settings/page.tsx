'use client';

/**
 * @fileoverview SLM & Cloud LLM Settings page.
 * Allows configuring the active LLM routing provider (Ollama, OpenAI, Anthropic),
 * tier-based 7B/14B/30B model routing tags, API credentials, inference temperature,
 * connection verification, and on-demand Ollama model pulls.
 */

import React, { useState, useEffect } from 'react';
import { useApp } from '@/context/AppContext';
import { AgentModelRoutingTable } from '@/components/AgentModelBadge';
import {
  Settings as SettingsIcon,
  Save,
  Server,
  Cloud,
  CheckCircle,
  XCircle,
  HelpCircle,
  Sliders,
} from 'lucide-react';

/**
 * Settings configuration page component.
 */
export default function SettingsPage() {
  const { checkProviderHealth, provider: activeProvider, providerConnected, availableModels, agentModels } = useApp();

  /** Active routing provider key ('ollama' | 'openai' | 'anthropic'). */
  const [provider, setProvider] = useState('ollama');
  /** Base URL for the local or remote Ollama server. */
  const [ollamaHost, setOllamaHost] = useState('http://127.0.0.1:11434');
  /** Default Ollama model tag when tier routing is disabled or overridden. */
  const [ollamaModel, setOllamaModel] = useState('gemma3:12b');
  /** Ollama model tag assigned to lightweight 7B-tier agents. */
  const [ollamaModel7b, setOllamaModel7b] = useState('qwen2.5:7b');
  /** Ollama model tag assigned to mid-tier 14B architecture/design/debug agents. */
  const [ollamaModel14b, setOllamaModel14b] = useState('qwen2.5-coder:14b');
  /** Ollama model tag assigned to the 30B Coder agent. */
  const [ollamaModel30b, setOllamaModel30b] = useState('qwen3-coder:30b');
  /** Whether automatic tier-based per-agent Ollama routing is enabled. */
  const [tierRoutingEnabled, setTierRoutingEnabled] = useState(true);
  /** Transient OpenAI API key input (never pre-populated from server). */
  const [openaiApiKey, setOpenaiApiKey] = useState('');
  /** Whether an OpenAI API key is already saved on the server. */
  const [openaiApiKeyConfigured, setOpenaiApiKeyConfigured] = useState(false);
  const [openaiModel, setOpenaiModel] = useState('gpt-4o-mini');
  /** Transient Anthropic API key input (never pre-populated from server). */
  const [anthropicApiKey, setAnthropicApiKey] = useState('');
  /** Whether an Anthropic API key is already saved on the server. */
  const [anthropicApiKeyConfigured, setAnthropicApiKeyConfigured] = useState(false);
  const [anthropicModel, setAnthropicModel] = useState('claude-3-5-sonnet-20241022');
  const [temperature, setTemperature] = useState(0.2);

  /** Status indicator for provider connection verification. */
  const [testStatus, setTestStatus] = useState<'idle' | 'testing' | 'success' | 'failed'>('idle');
  /** Status indicator for settings persistence requests. */
  const [saveStatus, setSaveStatus] = useState<'idle' | 'saving' | 'success' | 'failed'>('idle');
  /** Model tag currently being pulled via `/api/models/pull`, if any. */
  const [pullingModel, setPullingModel] = useState<string | null>(null);
  /** Latest NDJSON status line emitted while pulling an Ollama model. */
  const [pullStatus, setPullStatus] = useState<string>('');

  // Load existing persisted settings on mount (API keys are masked by the server)
  useEffect(() => {
    fetch('/api/settings')
      .then((res) => {
        if (res.ok) return res.json();
        throw new Error();
      })
      .then((data) => {
        if (data.provider) setProvider(data.provider);
        if (data.ollamaHost) setOllamaHost(data.ollamaHost);
        if (data.ollamaModel) setOllamaModel(data.ollamaModel);
        if (data.ollamaModel7b) setOllamaModel7b(data.ollamaModel7b);
        if (data.ollamaModel14b) setOllamaModel14b(data.ollamaModel14b);
        if (data.ollamaModel30b) setOllamaModel30b(data.ollamaModel30b);
        if (typeof data.tierRoutingEnabled === 'boolean') setTierRoutingEnabled(data.tierRoutingEnabled);
        if (data.openaiModel) setOpenaiModel(data.openaiModel);
        if (data.anthropicModel) setAnthropicModel(data.anthropicModel);
        setOpenaiApiKeyConfigured(Boolean(data.openaiApiKeyConfigured));
        setAnthropicApiKeyConfigured(Boolean(data.anthropicApiKeyConfigured));
      })
      .catch(() => {});
  }, []);

  /**
   * Persists updated provider, model routing, and API key settings to `/api/settings`
   * and refreshes global provider health state.
   */
  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaveStatus('saving');

    try {
      const res = await fetch('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider,
          ollamaHost,
          ollamaModel,
          ollamaModel7b,
          ollamaModel14b,
          ollamaModel30b,
          tierRoutingEnabled,
          openaiApiKey,
          openaiModel,
          anthropicApiKey,
          anthropicModel,
        }),
      });

      if (res.ok) {
        const resData = await res.json();
        if (resData?.settings) {
          setOpenaiApiKeyConfigured(Boolean(resData.settings.openaiApiKeyConfigured));
          setAnthropicApiKeyConfigured(Boolean(resData.settings.anthropicApiKeyConfigured));
        }
        setOpenaiApiKey('');
        setAnthropicApiKey('');
        setSaveStatus('success');
        await checkProviderHealth(false);
        setTimeout(() => setSaveStatus('idle'), 3000);
      } else {
        setSaveStatus('failed');
      }
    } catch {
      setSaveStatus('failed');
    }
  };

  /**
   * Runs a live remote verification check against the configured LLM provider.
   */
  const handleTestConnection = async () => {
    setTestStatus('testing');
    const isConnected = await checkProviderHealth(true);
    setTestStatus(isConnected ? 'success' : 'failed');
    setTimeout(() => setTestStatus('idle'), 4000);
  };

  /**
   * Streams an Ollama model download from `/api/models/pull` and updates progress status.
   *
   * @param modelTag - Target Ollama model tag to pull.
   */
  const handlePullModel = async (modelTag: string) => {
    if (!modelTag || pullingModel) return;
    setPullingModel(modelTag);
    setPullStatus(`Downloading ${modelTag}...`);
    try {
      const res = await fetch('/api/models/pull', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ modelName: modelTag }),
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        setPullStatus(errData.error || `Failed to pull ${modelTag}`);
        return;
      }
      // Consume newline-delimited JSON progress events from Ollama pull stream
      if (res.body) {
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() ?? '';
          for (const line of lines) {
            if (!line.trim()) continue;
            try {
              const evt = JSON.parse(line);
              if (evt.error) setPullStatus(`Error: ${evt.error}`);
              else if (evt.status) setPullStatus(evt.status);
            } catch {}
          }
        }
      }
      await checkProviderHealth(true);
    } catch (err: unknown) {
      setPullStatus(err instanceof Error ? err.message : `Error pulling ${modelTag}`);
    } finally {
      setPullingModel(null);
    }
  };

  return (
    <main className="flex-1 overflow-y-auto bg-slate-950 p-6 flex flex-col gap-6">
      {/* Page Header */}
      <div className="border-b border-slate-700 pb-4">
        <h2 className="text-xl font-bold text-on-surface">SLM Model Settings</h2>
        <p className="text-xs text-slate-400 mt-1">Control center for local model routing and credentials.</p>
      </div>

      <div className="max-w-2xl bg-slate-900 border border-slate-700 rounded-lg p-6 flex flex-col gap-6">
        <form onSubmit={handleSave} className="flex flex-col gap-6">
          
          {/* LLM Provider Selection */}
          <div className="flex flex-col gap-2">
            <label className="text-xs font-bold text-slate-400 uppercase tracking-wider flex items-center gap-1">
              <Cloud className="w-4 h-4 text-electric-indigo" /> LLM Routing Provider
            </label>
            <select
              value={provider}
              onChange={(e) => setProvider(e.target.value)}
              className="bg-slate-950 border border-slate-700 rounded p-2 text-xs font-mono text-on-surface focus:border-electric-indigo outline-none"
            >
              <option value="ollama">Ollama (Local LLM)</option>
              <option value="openai">OpenAI API (Cloud)</option>
              <option value="anthropic">Anthropic API (Cloud)</option>
            </select>
          </div>

          {/* Conditional provider details */}
          {provider === 'ollama' && (
            <div className="border border-slate-800 bg-slate-950/40 p-4 rounded flex flex-col gap-4">
              <div className="flex justify-between items-center border-b border-slate-800 pb-2">
                <span className="text-xs font-bold text-slate-300 flex items-center gap-1.5">
                  <Server className="w-4 h-4 text-emerald-ship" /> Ollama Local Config
                </span>
                <button
                  type="button"
                  onClick={handleTestConnection}
                  disabled={testStatus === 'testing'}
                  className="px-3 py-1 bg-slate-900 border border-slate-700 rounded text-[10px] font-bold text-slate-300 hover:text-on-surface hover:border-slate-500 transition-colors"
                >
                  {testStatus === 'testing' ? 'Testing...' : 'Test Connection'}
                </button>
              </div>

              {testStatus === 'success' && (
                <div className="text-[11px] text-emerald-400 flex items-center gap-1 font-mono">
                  <CheckCircle className="w-3.5 h-3.5" /> Connection verified successfully.
                </div>
              )}
              {testStatus === 'failed' && (
                <div className="text-[11px] text-red-400 flex items-center gap-1 font-mono animate-pulse">
                  <XCircle className="w-3.5 h-3.5" /> Connection failed. Start Ollama and expose port 11434.
                </div>
              )}

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="flex flex-col gap-1">
                  <label className="text-[10px] font-bold text-slate-500 font-mono">Ollama Host Address</label>
                  <input
                    type="text"
                    value={ollamaHost}
                    onChange={(e) => setOllamaHost(e.target.value)}
                    className="bg-slate-950 border border-slate-700 rounded p-2 text-xs font-mono text-on-surface focus:border-electric-indigo outline-none"
                    placeholder="e.g. http://localhost:11434"
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <label className="text-[10px] font-bold text-slate-500 font-mono">Inference Model Tag</label>
                  {providerConnected && activeProvider === 'ollama' && availableModels.length > 0 ? (
                    <select
                      value={ollamaModel}
                      onChange={(e) => setOllamaModel(e.target.value)}
                      className="bg-slate-950 border border-slate-700 rounded p-2 text-xs font-mono text-on-surface focus:border-electric-indigo outline-none cursor-pointer"
                    >
                      {availableModels.map((m) => (
                        <option key={m} value={m} className="bg-slate-900 text-slate-300">
                          {m}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      type="text"
                      value={ollamaModel}
                      onChange={(e) => setOllamaModel(e.target.value)}
                      className="bg-slate-950 border border-slate-700 rounded p-2 text-xs font-mono text-on-surface focus:border-electric-indigo outline-none"
                      placeholder="e.g. llama3:8b-instruct"
                    />
                  )}
                </div>
              </div>

              {/* Tier-Based Per-Agent Ollama Routing */}
              <div className="border-t border-slate-800 pt-3 flex flex-col gap-3">
                <div className="flex items-center justify-between">
                  <div>
                    <div className="text-[11px] font-bold text-slate-300">Tier-Based Agent Model Routing</div>
                    <div className="text-[10px] text-slate-500 font-mono">
                      Assigns 7B, 14B, or 30B Ollama tags per agent role; missing models auto-download on run.
                    </div>
                  </div>
                  <label className="flex items-center gap-2 cursor-pointer text-[11px] font-mono text-slate-300">
                    <input
                      type="checkbox"
                      checked={tierRoutingEnabled}
                      onChange={(e) => setTierRoutingEnabled(e.target.checked)}
                      className="accent-electric-indigo"
                    />
                    <span>Enabled</span>
                  </label>
                </div>

                {tierRoutingEnabled && (
                  <>
                    <datalist id="ollama-installed-tags">
                      {availableModels.map((m) => (
                        <option key={m} value={m} />
                      ))}
                    </datalist>
                    <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                      <div className="flex flex-col gap-1">
                        <label className="text-[10px] font-bold text-indigo-300 font-mono">
                          7B Tier (Queen, Planner, Security, Reviewer)
                        </label>
                        <input
                          type="text"
                          list="ollama-installed-tags"
                          value={ollamaModel7b}
                          onChange={(e) => setOllamaModel7b(e.target.value)}
                          className="bg-slate-950 border border-slate-700 rounded p-2 text-xs font-mono text-on-surface focus:border-electric-indigo outline-none"
                          placeholder="qwen2.5:7b"
                        />
                      </div>
                      <div className="flex flex-col gap-1">
                        <label className="text-[10px] font-bold text-cyan-300 font-mono">
                          14B Tier (Architect, System, Designer, Blueprinter, Debugger)
                        </label>
                        <input
                          type="text"
                          list="ollama-installed-tags"
                          value={ollamaModel14b}
                          onChange={(e) => setOllamaModel14b(e.target.value)}
                          className="bg-slate-950 border border-slate-700 rounded p-2 text-xs font-mono text-on-surface focus:border-electric-indigo outline-none"
                          placeholder="qwen2.5-coder:14b"
                        />
                      </div>
                      <div className="flex flex-col gap-1">
                        <label className="text-[10px] font-bold text-amber-300 font-mono">
                          30B Tier (Coder)
                        </label>
                        <input
                          type="text"
                          list="ollama-installed-tags"
                          value={ollamaModel30b}
                          onChange={(e) => setOllamaModel30b(e.target.value)}
                          className="bg-slate-950 border border-slate-700 rounded p-2 text-xs font-mono text-on-surface focus:border-electric-indigo outline-none"
                          placeholder="qwen3-coder:30b"
                        />
                      </div>
                    </div>
                  </>
                )}
              </div>
            </div>
          )}

          {provider === 'openai' && (
            <div className="border border-slate-800 bg-slate-950/40 p-4 rounded flex flex-col gap-4">
              <div className="flex justify-between items-center border-b border-slate-800 pb-2">
                <span className="text-xs font-bold text-slate-300 flex items-center gap-1.5">
                  <Cloud className="w-4 h-4 text-electric-indigo" /> OpenAI Configuration
                </span>
                <button
                  type="button"
                  onClick={handleTestConnection}
                  disabled={testStatus === 'testing'}
                  className="px-3 py-1 bg-slate-900 border border-slate-700 rounded text-[10px] font-bold text-slate-300 hover:text-on-surface hover:border-slate-500 transition-colors"
                >
                  {testStatus === 'testing' ? 'Testing...' : 'Verify Saved Key'}
                </button>
              </div>
              {testStatus === 'success' && (
                <div className="text-[11px] text-emerald-400 flex items-center gap-1 font-mono">
                  <CheckCircle className="w-3.5 h-3.5" /> OpenAI API verified successfully.
                </div>
              )}
              {testStatus === 'failed' && (
                <div className="text-[11px] text-red-400 flex items-center gap-1 font-mono animate-pulse">
                  <XCircle className="w-3.5 h-3.5" /> Save a valid OpenAI API key first, then retry verification.
                </div>
              )}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="flex flex-col gap-1">
                  <label className="text-[10px] font-bold text-slate-500 font-mono">OpenAI API Key</label>
                  <input
                    type="password"
                    value={openaiApiKey}
                    onChange={(e) => setOpenaiApiKey(e.target.value)}
                    className="bg-slate-950 border border-slate-700 rounded p-2 text-xs font-mono text-on-surface focus:border-electric-indigo outline-none"
                    placeholder={openaiApiKeyConfigured ? 'Configured (enter new key to replace)' : 'sk-...'}
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <label className="text-[10px] font-bold text-slate-500 font-mono">Target Model</label>
                  <input
                    type="text"
                    value={openaiModel}
                    onChange={(e) => setOpenaiModel(e.target.value)}
                    className="bg-slate-950 border border-slate-700 rounded p-2 text-xs font-mono text-on-surface focus:border-electric-indigo outline-none"
                  />
                </div>
              </div>
            </div>
          )}

          {provider === 'anthropic' && (
            <div className="border border-slate-800 bg-slate-950/40 p-4 rounded flex flex-col gap-4">
              <div className="flex justify-between items-center border-b border-slate-800 pb-2">
                <span className="text-xs font-bold text-slate-300 flex items-center gap-1.5">
                  <Cloud className="w-4 h-4 text-electric-indigo" /> Anthropic Configuration
                </span>
                <button
                  type="button"
                  onClick={handleTestConnection}
                  disabled={testStatus === 'testing'}
                  className="px-3 py-1 bg-slate-900 border border-slate-700 rounded text-[10px] font-bold text-slate-300 hover:text-on-surface hover:border-slate-500 transition-colors"
                >
                  {testStatus === 'testing' ? 'Testing...' : 'Verify Saved Key'}
                </button>
              </div>
              {testStatus === 'success' && (
                <div className="text-[11px] text-emerald-400 flex items-center gap-1 font-mono">
                  <CheckCircle className="w-3.5 h-3.5" /> Anthropic API verified successfully.
                </div>
              )}
              {testStatus === 'failed' && (
                <div className="text-[11px] text-red-400 flex items-center gap-1 font-mono animate-pulse">
                  <XCircle className="w-3.5 h-3.5" /> Save a valid Anthropic API key first, then retry verification.
                </div>
              )}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="flex flex-col gap-1">
                  <label className="text-[10px] font-bold text-slate-500 font-mono">Anthropic API Key</label>
                  <input
                    type="password"
                    value={anthropicApiKey}
                    onChange={(e) => setAnthropicApiKey(e.target.value)}
                    className="bg-slate-950 border border-slate-700 rounded p-2 text-xs font-mono text-on-surface focus:border-electric-indigo outline-none"
                    placeholder={anthropicApiKeyConfigured ? 'Configured (enter new key to replace)' : 'sk-ant-...'}
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <label className="text-[10px] font-bold text-slate-500 font-mono">Target Model</label>
                  <input
                    type="text"
                    value={anthropicModel}
                    onChange={(e) => setAnthropicModel(e.target.value)}
                    className="bg-slate-950 border border-slate-700 rounded p-2 text-xs font-mono text-on-surface focus:border-electric-indigo outline-none"
                  />
                </div>
              </div>
            </div>
          )}

          {/* Hyperparameters Controls */}
          <div className="border border-slate-800 p-4 rounded flex flex-col gap-4">
            <span className="text-xs font-bold text-slate-300 flex items-center gap-1.5 border-b border-slate-800 pb-2">
              <Sliders className="w-4 h-4 text-electric-indigo" /> Hyperparameters
            </span>
            <div className="flex flex-col gap-2">
              <div className="flex justify-between items-center text-[10px] font-mono text-slate-400">
                <span>Inference Temperature</span>
                <span>{temperature}</span>
              </div>
              <input
                type="range"
                min="0"
                max="1.0"
                step="0.05"
                value={temperature}
                onChange={(e) => setTemperature(parseFloat(e.target.value))}
                className="w-full h-1 bg-slate-950 rounded-lg appearance-none cursor-pointer accent-electric-indigo"
              />
              <span className="text-[9px] text-slate-500 font-mono">
                Lower values yield deterministic structural code; higher values encourage creative architectural splits.
              </span>
            </div>
          </div>

          {/* Submit */}
          <div className="flex justify-between items-center border-t border-slate-800 pt-4 mt-2">
            <div className="text-[11px] font-mono">
              {saveStatus === 'success' && <span className="text-emerald-400">Settings saved successfully.</span>}
              {saveStatus === 'failed' && <span className="text-red-400">Failed to save settings.</span>}
            </div>
            <button
              type="submit"
              disabled={saveStatus === 'saving'}
              className="bg-electric-indigo text-white px-6 py-2 rounded text-xs font-bold hover:bg-indigo-500 transition-colors shadow-[0_0_12px_rgba(129,140,248,0.5)] flex items-center gap-2 disabled:opacity-50"
            >
              <Save className="w-4 h-4" />
              {saveStatus === 'saving' ? 'Saving...' : 'Save Configuration'}
            </button>
          </div>

        </form>
      </div>

      <div className="max-w-2xl">
        <AgentModelRoutingTable
          agentModels={agentModels}
          onPullModel={handlePullModel}
          pullingModel={pullingModel}
          pullStatus={pullStatus}
        />
      </div>
    </main>
  );
}
