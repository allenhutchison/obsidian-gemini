import { App, Notice } from 'obsidian';
import { pinSessionChatModel } from '../../models';
import { ChatSession } from '../../types/agent';
import { isSameSession } from './session-identity';
import { GeminiConversationEntry } from '../../types/conversation';
import type { ObsidianGemini } from '../../types/plugin';
import { ModelClientFactory } from '../../api';
import { HandlerPriority } from '../../types/agent-events';
import { renameSessionHistoryFile } from '../../agent/session-rename';
import { formatLocalDate } from '../../utils/format-utils';
import { t } from '../../i18n';

/**
 * Callbacks for UI operations that the session manager needs to trigger
 */
export interface SessionUICallbacks {
	/** Clear the chat container */
	clearChat: () => void;

	/** Display a message in the chat */
	displayMessage: (entry: GeminiConversationEntry) => Promise<void>;

	/** Update the session header UI */
	updateSessionHeader: () => void;

	/** Update the context panel UI */
	updateContextPanel: () => void;

	/** Show the empty state UI */
	showEmptyState: () => Promise<void>;

	/** Focus the input field */
	focusInput: () => void;
}

/**
 * Mutable state references that the session manager needs access to
 */
export interface SessionState {
	/** Reference to allowed tools set */
	allowedWithoutConfirmation: Set<string>;

	/** User input element */
	userInput: HTMLDivElement;
}

/**
 * Manages agent session lifecycle, loading, and metadata updates.
 * Extracted from AgentView to separate session management concerns.
 */
export class AgentViewSession {
	private currentSession: ChatSession | null = null;
	private unsubscribers: (() => void)[] = [];

	constructor(
		private app: App,
		private plugin: ObsidianGemini,
		private uiCallbacks: SessionUICallbacks,
		private state: SessionState
	) {
		// Auto-label sessions after each turn completes
		const unsub = this.plugin.agentEventBus?.on(
			'turnEnd',
			async () => {
				await this.autoLabelSessionIfNeeded();
			},
			HandlerPriority.INTERNAL
		);
		if (unsub) this.unsubscribers.push(unsub);
	}

	/**
	 * Unsubscribe from event bus handlers.
	 */
	destroy(): void {
		for (const unsub of this.unsubscribers) {
			unsub();
		}
		this.unsubscribers = [];
	}

	/**
	 * Get the current session
	 */
	getCurrentSession(): ChatSession | null {
		return this.currentSession;
	}

	/**
	 * Set the current session (for loading from external sources)
	 */
	setCurrentSession(session: ChatSession | null) {
		this.currentSession = session;
	}

	/**
	 * Create a new agent session
	 */
	async createNewSession() {
		try {
			// Clear current session and UI state
			this.currentSession = null;
			this.uiCallbacks.clearChat();
			this.state.allowedWithoutConfirmation.clear(); // Clear session-level permissions
			// Clear input if it has content
			if (this.state.userInput) {
				this.state.userInput.innerHTML = '';
			}

			// Create new session with default context (no initial files)
			this.currentSession = await this.plugin.sessionManager.createAgentSession();

			// Update UI (no history to load for new session)
			this.uiCallbacks.updateSessionHeader();
			this.uiCallbacks.updateContextPanel();
			await this.uiCallbacks.showEmptyState();

			// Focus on input
			this.uiCallbacks.focusInput();
		} catch (error) {
			this.plugin.logger.error('Failed to create agent session:', error);
			new Notice(t('agent.session.createFailed'));
		}
	}

	/**
	 * Check if a session is the current session
	 * Compares both session ID and history path for robustness
	 */
	isCurrentSession(session: ChatSession): boolean {
		return isSameSession(session, this.currentSession);
	}

	/**
	 * Load session history and display messages
	 */
	async loadSessionHistory() {
		if (!this.currentSession) return;

		try {
			const history = await this.plugin.sessionHistory.getHistoryForSession(this.currentSession);
			this.uiCallbacks.clearChat();

			for (const entry of history) {
				await this.uiCallbacks.displayMessage(entry);
			}
		} catch (error) {
			this.plugin.logger.error('Failed to load session history:', error);
		}
	}

	/**
	 * Update session metadata in the history file.
	 *
	 * @param session - The session to persist. Defaults to the active session.
	 *                  Pass an explicit session when the caller has been holding
	 *                  it across an await and the active session may have changed
	 *                  underneath it.
	 */
	async updateSessionMetadata(session?: ChatSession) {
		const target = session ?? this.currentSession;
		if (!target) return;

		try {
			await this.plugin.sessionHistory.updateSessionMetadata(target);
		} catch (error) {
			this.plugin.logger.error('Failed to update session metadata:', error);
		}
	}

	/**
	 * Update the session header UI
	 */
	updateSessionHeader() {
		this.uiCallbacks.updateSessionHeader();
	}

	/**
	 * Load an existing session
	 */
	async loadSession(session: ChatSession) {
		try {
			this.currentSession = session;
			this.state.allowedWithoutConfirmation.clear(); // Clear session-level permissions when loading from history

			// Clear chat and reload history
			this.uiCallbacks.clearChat();
			await this.loadSessionHistory();

			// Update UI
			this.uiCallbacks.updateSessionHeader();
			this.uiCallbacks.updateContextPanel();
		} catch (error) {
			this.plugin.logger.error('Failed to load session:', error);
			new Notice(t('agent.session.loadFailed'));
		}
	}

	/**
	 * Auto-label session after first complete turn if it still has default title.
	 * Triggered by the turnEnd event bus hook.
	 */
	async autoLabelSessionIfNeeded() {
		// Snapshot the session before any await. Title generation is a model call
		// that takes seconds; if the user switches sessions while it is in flight,
		// every later `this.currentSession` read resolves to a *different* session,
		// and we would write this session's generated title onto that one —
		// renaming its history file and persisting its metadata. Mirrors the
		// `editingSession` guard the manual title edit already uses.
		const session = this.currentSession;
		if (!session) return;

		// Check if this is still using a default title
		if (!session.title.startsWith('Agent Session') && !session.title.startsWith('New Agent Session')) {
			return; // Already has a custom title
		}

		// Check if we've already attempted to label this session
		if (session.metadata?.autoLabeled) {
			return;
		}

		// Get the conversation history
		const history = await this.plugin.sessionHistory.getHistoryForSession(session);

		// Need at least a user message and a model response
		const hasUserMessage = history.some((entry) => entry.role === 'user');
		const hasModelMessage = history.some((entry) => entry.role === 'model');
		if (!hasUserMessage || !hasModelMessage) return;

		try {
			// Build context for title generation — include the full first exchange
			const firstUserMsg = history.find((e) => e.role === 'user')?.message || '';
			const firstModelMsg = history.find((e) => e.role === 'model')?.message || '';
			// Truncate model response to avoid sending too much
			const modelSummary = firstModelMsg.length > 500 ? firstModelMsg.slice(0, 500) + '...' : firstModelMsg;

			const contextFiles = session.context.contextFiles.map((f) => f.basename).join(', ');

			const titlePrompt = `Based on this conversation, suggest a concise title (max 40 characters) that captures the main topic or purpose. Return only the title text, no quotes or explanation.

${contextFiles ? `Context Files: ${contextFiles}\n` : ''}User: ${firstUserMsg}
Assistant: ${modelSummary}`;

			// Resolve the session's provider and model once, the way a turn does
			// (#1679). The title call carries the session's first exchange, so
			// routing it to the global chat provider would send that text to a
			// provider this session was deliberately pinned away from.
			const modelConfig = pinSessionChatModel(this.plugin.settings, session.modelConfig);
			if (!modelConfig.model || !modelConfig.provider) {
				// Nothing to route to: either no model resolved (a pinned provider
				// whose model list hasn't loaded) or no provider — `pinSessionChatModel`
				// leaves the provider unset when chat is routed to 'none' while still
				// resolving a role-default model name, so the model check alone would
				// fall through to a client build that throws. An empty request model
				// would also make the client re-read live settings. Skip titling and
				// leave the session eligible for the next turn rather than guessing a
				// provider.
				this.plugin.logger.debug('[AgentView] No chat route resolved; skipping session auto-title');
				return;
			}
			const modelApi = ModelClientFactory.createChatModel(this.plugin, modelConfig.provider);
			const response = await modelApi.generateModelResponse({
				kind: 'extended',
				userMessage: titlePrompt,
				conversationHistory: [],
				model: modelConfig.model,
				prompt: titlePrompt,
				renderContent: false,
			});

			// Extract and sanitize the title
			let generatedTitle = response.markdown
				.trim()
				.replace(/^["']+/, '') // Remove leading quotes
				.replace(/["']+$/, '') // Remove trailing quotes
				.substring(0, 40); // Ensure max length

			if (generatedTitle && generatedTitle.length > 0) {
				// Prepend date for chronological sorting
				const datePrefix = formatLocalDate();
				const fullTitle = `${datePrefix} ${generatedTitle}`;

				// Update session title
				session.title = fullTitle;

				// Mark session as auto-labeled to prevent multiple attempts
				if (!session.metadata) {
					session.metadata = {};
				}
				session.metadata.autoLabeled = true;

				// Rename the history file to match the generated title. Collision
				// handling (unique-suffix resolution + retry) lives in the shared
				// helper; the title is still applied when the rename is skipped.
				session.historyPath = await renameSessionHistoryFile(
					this.app,
					session.historyPath,
					fullTitle,
					this.plugin.logger
				);

				// Persist the session we labelled, not whichever one is active now.
				await this.updateSessionMetadata(session);

				// The header renders the *active* session, so only refresh it when
				// the session we just labelled is still the one on screen.
				if (this.isCurrentSession(session)) {
					this.updateSessionHeader();
				}

				this.plugin.logger.log(`Auto-labeled session: ${fullTitle}`);
			}
		} catch (error) {
			this.plugin.logger.error('Failed to auto-label session:', error);
			// Don't show error to user - auto-labeling is a nice-to-have feature
		}
	}
}
