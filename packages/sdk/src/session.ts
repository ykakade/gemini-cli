/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type AgentLoopContext,
  Config,
  type ConfigParameters,
  AuthType,
  PREVIEW_GEMINI_MODEL_AUTO,
  GeminiEventType,
  type ToolCallRequestInfo,
  type ServerGeminiStreamEvent,
  type GeminiClient,
  type Content,
  scheduleAgentTools,
  getAuthTypeFromEnv,
  type ToolRegistry,
  loadSkillsFromDir,
  ActivateSkillTool,
  type ResumedSessionData,
  PolicyDecision,
  debugLogger,
} from '@google/gemini-cli-core';

import { type Tool, SdkTool } from './tool.js';
import { SdkAgentFilesystem } from './fs.js';
import { SdkAgentShell } from './shell.js';
import type {
  SessionContext,
  GeminiCliAgentOptions,
  SystemInstructions,
} from './types.js';
import type { SkillReference } from './skills.js';
import type { GeminiCliAgent } from './agent.js';

/** Core objects that exist only while a session is initialized. */
interface SessionRuntime {
  readonly config: Config;
  readonly client: GeminiClient;
}

/**
 * Represents an interactive conversation session with a Gemini CLI agent.
 *
 * A session manages the conversation lifecycle: initialization, sending messages
 * via streaming, handling tool calls, and maintaining conversation history.
 *
 * Create a session via {@link GeminiCliAgent.session} or resume one with
 * {@link GeminiCliAgent.resumeSession}. Creating a session does not acquire any
 * process-wide resources; initializing it does. Call {@link dispose} to release
 * them when the session is no longer needed.
 */
export class GeminiCliSession {
  private readonly configParams: ConfigParameters;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private readonly tools: Array<Tool<any>>;
  private readonly skillRefs: SkillReference[];
  private readonly instructions: SystemInstructions | undefined;
  private readonly disposeController = new AbortController();
  private runtime: SessionRuntime | undefined;
  private initPromise: Promise<SessionRuntime> | undefined;
  private disposePromise: Promise<void> | undefined;

  constructor(
    options: GeminiCliAgentOptions,
    private readonly sessionId: string,
    private readonly agent: GeminiCliAgent,
    private readonly resumedData?: ResumedSessionData,
  ) {
    this.instructions = options.instructions;
    const cwd = options.cwd || process.cwd();
    this.tools = options.tools || [];
    this.skillRefs = options.skills || [];

    let initialMemory = '';
    if (typeof this.instructions === 'string') {
      initialMemory = this.instructions;
    } else if (this.instructions && typeof this.instructions !== 'function') {
      throw new Error('Instructions must be a string or a function.');
    }

    this.configParams = {
      sessionId: this.sessionId,
      targetDir: cwd,
      cwd,
      debugMode: options.debug ?? false,
      model: options.model || PREVIEW_GEMINI_MODEL_AUTO,
      userMemory: initialMemory,
      // Minimal config
      enableHooks: false,
      mcpEnabled: false,
      extensionsEnabled: false,
      recordResponses: options.recordResponses,
      fakeResponses: options.fakeResponses,
      skillsSupport: true,
      adminSkillsEnabled: true,
      policyEngineConfig: {
        // TODO: Revisit this default when we have a mechanism for wiring up approvals
        defaultDecision: PolicyDecision.ALLOW,
      },
    };
  }

  /**
   * The unique identifier for this session.
   */
  get id(): string {
    return this.sessionId;
  }

  /**
   * Initialize the session by setting up authentication, loading skills,
   * and registering tools. Must be called before {@link sendStream}.
   *
   * This method is idempotent — calling it multiple times has no effect
   * after the first successful initialization, and overlapping calls share one
   * initialization. If initialization fails, everything it acquired is released
   * and the next call starts again from scratch.
   *
   * @throws {Error} If the session has been disposed.
   */
  async initialize(): Promise<void> {
    await this.ensureInitialized();
  }

  /**
   * Release the resources held by this session, such as process-wide event
   * listeners. Any stream that is still running is aborted.
   *
   * This method is idempotent and is safe to call at any time, including before
   * or during {@link initialize}. A disposed session cannot be used again; to
   * continue the conversation, use {@link GeminiCliAgent.resumeSession}.
   */
  async dispose(): Promise<void> {
    this.disposePromise ??= this.disposeRuntime();
    return this.disposePromise;
  }

  private async disposeRuntime(): Promise<void> {
    this.disposeController.abort();

    try {
      await this.initPromise;
    } catch {
      // A failed initialization releases its own resources and reports the
      // error to the caller of initialize().
    }

    const runtime = this.runtime;
    this.runtime = undefined;
    await runtime?.config.dispose();
  }

  private get isDisposed(): boolean {
    return this.disposeController.signal.aborted;
  }

  private throwIfDisposed(): void {
    if (this.isDisposed) {
      throw new Error(`Session ${this.sessionId} has been disposed.`);
    }
  }

  private async ensureInitialized(): Promise<SessionRuntime> {
    this.throwIfDisposed();
    this.initPromise ??= this.createRuntime();
    return this.initPromise;
  }

  /**
   * Builds the core objects for this session. `Config` registers process-wide
   * listeners as soon as it is constructed, so it is created here rather than in
   * the session constructor, and disposed if any later step fails.
   */
  private async createRuntime(): Promise<SessionRuntime> {
    let config: Config | undefined;
    try {
      config = new Config(this.configParams);
      const client = await this.setUpConfig(config);
      this.throwIfDisposed();
      this.runtime = { config, client };
      return this.runtime;
    } catch (error) {
      try {
        await config?.dispose();
      } catch (disposeError) {
        debugLogger.warn(
          'Failed to clean up after session initialization error:',
          disposeError,
        );
      }
      // Let the next initialize() call retry with a fresh Config.
      this.initPromise = undefined;
      throw error;
    }
  }

  private async setUpConfig(config: Config): Promise<GeminiClient> {
    const authType = getAuthTypeFromEnv() || AuthType.COMPUTE_ADC;

    await config.refreshAuth(authType);
    await config.initialize();

    // Load additional skills from options
    if (this.skillRefs.length > 0) {
      const skillManager = config.getSkillManager();

      const loadPromises = this.skillRefs.map(async (ref) => {
        try {
          if (ref.type === 'dir') {
            return await loadSkillsFromDir(ref.path);
          }
        } catch (e) {
          // TODO: refactor this to use a proper logger interface
          // eslint-disable-next-line no-console
          console.error(`Failed to load skills from ${ref.path}:`, e);
        }
        return [];
      });

      const loadedSkills = (await Promise.all(loadPromises)).flat();

      if (loadedSkills.length > 0) {
        skillManager.addSkills(loadedSkills);
      }
    }

    // Re-register ActivateSkillTool if we have skills
    const skillManager = config.getSkillManager();
    if (skillManager.getSkills().length > 0) {
      const loopContext: AgentLoopContext = config;
      const registry = loopContext.toolRegistry;
      const toolName = ActivateSkillTool.Name;
      if (registry.getTool(toolName)) {
        registry.unregisterTool(toolName);
      }
      registry.registerTool(
        new ActivateSkillTool(config, loopContext.messageBus),
      );
    }

    // Register tools
    const loopContext2: AgentLoopContext = config;
    const registry = loopContext2.toolRegistry;
    const messageBus = loopContext2.messageBus;

    for (const toolDef of this.tools) {
      const sdkTool = new SdkTool(toolDef, messageBus, this.agent, undefined);
      registry.registerTool(sdkTool);
    }

    const client = loopContext2.geminiClient;

    if (this.resumedData) {
      const history: Content[] = this.resumedData.conversation.messages.map(
        (m) => {
          const role = m.type === 'gemini' ? 'model' : 'user';
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          let parts: any[] = [];
          if (Array.isArray(m.content)) {
            parts = m.content;
          } else if (m.content) {
            parts = [{ text: String(m.content) }];
          }
          return { role, parts };
        },
      );
      await client.resumeChat(history, this.resumedData);
    }

    return client;
  }

  /**
   * Send a prompt to the model and yield streaming events as they arrive.
   *
   * Handles the full agentic loop: sends the user prompt, streams model
   * responses, executes any tool calls the model requests, and continues
   * the loop until the model produces a final response with no tool calls.
   * Disposing the session aborts the stream.
   *
   * @param prompt - The user message to send.
   * @param signal - Optional {@link AbortSignal} to cancel the stream.
   * @yields {@link ServerGeminiStreamEvent} events as they are received from
   *   the model.
   * @throws {Error} If the session was disposed before the stream started.
   *
   * @example
   * ```typescript
   * for await (const event of session.sendStream('Explain this code')) {
   *   if (event.type === GeminiEventType.ModelResponse) {
   *     process.stdout.write(event.value);
   *   }
   * }
   * ```
   */
  async *sendStream(
    prompt: string,
    signal?: AbortSignal,
  ): AsyncGenerator<ServerGeminiStreamEvent> {
    const { config, client } = await this.ensureInitialized();
    const abortSignal = AbortSignal.any(
      signal
        ? [signal, this.disposeController.signal]
        : [this.disposeController.signal],
    );
    const sessionId = config.getSessionId();

    const fs = new SdkAgentFilesystem(config);
    const shell = new SdkAgentShell(config);

    let request: Parameters<GeminiClient['sendMessageStream']>[0] = [
      { text: prompt },
    ];

    while (!this.isDisposed) {
      if (typeof this.instructions === 'function') {
        const context: SessionContext = {
          sessionId,
          transcript: client.getHistory(),
          cwd: config.getWorkingDir(),
          timestamp: new Date().toISOString(),
          fs,
          shell,
          agent: this.agent,
          session: this,
        };
        const newInstructions = await this.instructions(context);
        if (this.isDisposed) return;
        config.setUserMemory(newInstructions);
        client.updateSystemInstruction();
      }

      const stream = client.sendMessageStream(request, abortSignal, sessionId);

      const toolCallsToSchedule: ToolCallRequestInfo[] = [];

      for await (const event of stream) {
        yield event;
        if (event.type === GeminiEventType.ToolCallRequest) {
          const toolCall = event.value;
          let args = toolCall.args;
          if (typeof args === 'string') {
            // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
            args = JSON.parse(args);
          }
          toolCallsToSchedule.push({
            ...toolCall,
            args,
            isClientInitiated: false,
            prompt_id: sessionId,
          });
        }
      }

      if (toolCallsToSchedule.length === 0) {
        break;
      }

      const transcript: readonly Content[] = client.getHistory();
      const context: SessionContext = {
        sessionId,
        transcript,
        cwd: config.getWorkingDir(),
        timestamp: new Date().toISOString(),
        fs,
        shell,
        agent: this.agent,
        session: this,
      };

      const loopContext: AgentLoopContext = config;
      const originalRegistry = loopContext.toolRegistry;
      const scopedRegistry: ToolRegistry = originalRegistry.clone();
      const originalGetTool = scopedRegistry.getTool.bind(scopedRegistry);
      scopedRegistry.getTool = (name: string) => {
        const tool = originalGetTool(name);
        if (tool instanceof SdkTool) {
          return tool.bindContext(context);
        }
        return tool;
      };

      const completedCalls = await scheduleAgentTools(
        config,
        toolCallsToSchedule,
        {
          schedulerId: sessionId,
          toolRegistry: scopedRegistry,
          signal: abortSignal,
        },
      );

      const functionResponses = completedCalls.flatMap(
        (call) => call.response.responseParts,
      );

      // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
      request = functionResponses as unknown as Parameters<
        GeminiClient['sendMessageStream']
      >[0];
    }
  }
}
