import { App, Menu, TFile, TFolder, Notice, setIcon, setTooltip } from 'obsidian';
import type { ObsidianGemini } from '../../types/plugin';
import { ChatSession } from '../../types/agent';
import { insertTextAtCursor } from '../../utils/dom-context';
import { isPathInFolder, shouldExcludePathForPlugin } from '../../utils/file-utils';
import { renameSessionHistoryFile } from '../../agent/session-rename';
import { collectFilesFromFolder } from '../../utils/folder-walk';
import {
	InlineAttachment,
	base64DecodedBytes,
	estimateAttachmentBytes,
	fileToBase64,
	generateAttachmentId,
	getMimeType,
	isSupportedImageType,
} from './inline-attachment';
import { attachVaultBinaryFile } from './attach-vault-file';
import { classifyFile, FileCategory, GEMINI_INLINE_DATA_LIMIT } from '../../utils/file-classification';
import { rasterizeSvg, SvgTooLargeError } from '../../utils/svg-rasterizer';
import { t } from '../../i18n';
import { PROVIDERS } from '../../api/providers/registry';
import { PROVIDER_SHORT_LABEL_KEY } from '../settings/display-values';

/**
 * Callbacks interface for UI interactions
 */
/** Where a skill-picker request came from: a typed `/`, or the send-bar button. */
export type SkillPickerSource = 'trigger' | 'button';

export interface UICallbacks {
	showFileMention: () => Promise<void>;
	showSkillPicker: (source: SkillPickerSource) => Promise<void>;
	showSessionList: () => Promise<void>;
	showSessionSettings: () => Promise<void>;
	createNewSession: () => Promise<void>;
	sendMessage: () => Promise<void>;
	stopAgentLoop: () => void;
	togglePlanMode: () => void;

	updateSessionMetadata: () => Promise<void>;
	isCurrentSession: (session: ChatSession) => boolean;
	addAttachment: (attachment: InlineAttachment) => void;
	getAttachments: () => InlineAttachment[];
	handleDroppedFiles: (files: TFile[]) => void;
	switchProject: () => void;
}

/**
 * Return type for UI elements
 */
export interface AgentUIElements {
	sessionHeader: HTMLElement;
	chatContainer: HTMLElement;
	userInput: HTMLDivElement;
	sendButton: HTMLButtonElement;
	planModeButton: HTMLButtonElement;
	imagePreviewContainer: HTMLElement;
	progressContainer: HTMLElement;
	tokenUsageContainer: HTMLElement;
}

/**
 * AgentViewUI handles creation and management of UI elements for the Agent View
 */
export class AgentViewUI {
	constructor(
		private app: App,
		private plugin: ObsidianGemini
	) {}

	/**
	 * Creates the main agent interface
	 */
	createAgentInterface(
		container: HTMLElement,
		_currentSession: ChatSession | null,
		callbacks: UICallbacks
	): AgentUIElements {
		// Add the main container class
		container.addClass('gemini-agent-container');

		// Compact header bar with title and primary controls
		const sessionHeader = container.createDiv({ cls: 'gemini-agent-header gemini-agent-header-compact' });

		// Chat container (will expand to fill available space)
		const chatContainer = container.createDiv({ cls: 'gemini-agent-chat' });

		// Progress bar container (fixed position above input)
		// Note: Child elements are created by AgentViewProgress.createProgressBar()
		const progressContainer = container.createDiv({ cls: 'gemini-agent-progress-container' });

		// Input area
		const inputArea = container.createDiv({ cls: 'gemini-agent-input-area' });

		// Token usage indicator (hidden by default, shown when setting enabled)
		const tokenUsageContainer = inputArea.createDiv({ cls: 'gemini-agent-token-usage' });
		tokenUsageContainer.hide();

		const { userInput, sendButton, planModeButton, imagePreviewContainer } = this.createInputArea(inputArea, callbacks);

		return {
			sessionHeader,
			chatContainer,
			userInput,
			sendButton,
			planModeButton,
			imagePreviewContainer,
			progressContainer,
			tokenUsageContainer,
		};
	}

	/**
	 * Creates the compact header with session controls
	 */
	createCompactHeader(sessionHeader: HTMLElement, currentSession: ChatSession | null, callbacks: UICallbacks): void {
		sessionHeader.empty();

		// Left section: Title and badges
		const leftSection = sessionHeader.createDiv({ cls: 'gemini-agent-header-left' });

		// Title container to maintain consistent layout
		const titleContainer = leftSection.createDiv({ cls: 'gemini-agent-title-container' });

		// Session title (inline, not as large)
		const title = titleContainer.createSpan({
			text: currentSession?.title || 'New Agent Session',
			cls: 'gemini-agent-title-compact',
		});

		// Make title editable on double-click
		title.addEventListener('dblclick', () => {
			// Snapshot the session at edit time. If the active session changes
			// before blur/Enter fires (or the header is re-rendered out from
			// under us), we must NOT write to the wrong session's file.
			const editingSession = currentSession;
			if (!editingSession) return;

			const input = titleContainer.createEl('input', {
				type: 'text',
				value: editingSession.title,
				cls: 'gemini-agent-title-input-compact',
			});

			title.hide();
			input.focus();
			input.select();

			let finished = false;
			const saveTitle = async () => {
				if (finished) return;
				finished = true;

				// Helper: is the session we started editing still the view's active
				// session AND is our input still in the DOM? We re-check this both
				// before starting async work and after every await, because
				// `callbacks.updateSessionMetadata` is a zero-arg callback bound to
				// the view's live currentSession — calling it after the session has
				// switched would corrupt the wrong session's metadata.
				const stillEditing = (): boolean => input.isConnected && callbacks.isCurrentSession(editingSession);

				try {
					if (!stillEditing()) return;

					const newTitle = input.value.trim();
					if (!newTitle || newTitle === editingSession.title) return;

					// Rename the history file to match the new title. The shared helper
					// resolves a numeric-suffixed path when another session file already
					// carries that name, so a duplicate title no longer throws away the
					// user's edit. The rename acts on the looked-up file by reference so
					// it always targets the correct file even if the session switched
					// during the await — but we must re-validate before continuing to
					// mutate session state and call the zero-arg metadata callback.
					editingSession.historyPath = await renameSessionHistoryFile(
						this.plugin.app,
						editingSession.historyPath,
						newTitle,
						this.plugin.logger
					);

					editingSession.title = newTitle;

					// Re-check after the rename await: if the active session switched,
					// the metadata callback would write to the wrong session. Skip it;
					// the rename is still valid for editingSession.
					if (!stillEditing()) {
						this.plugin.logger.warn(
							'Session switched during title edit; skipping metadata update for the renamed session.'
						);
						return;
					}

					await callbacks.updateSessionMetadata();
				} catch (err) {
					this.plugin.logger.error('Failed to save session title:', err);
				} finally {
					// Always restore the UI regardless of success/failure so the user
					// is never left with an orphaned input element.
					if (input.isConnected) {
						title.textContent = editingSession.title;
						title.show();
						input.remove();
					}
				}
			};

			input.addEventListener('blur', () => {
				void saveTitle();
			});
			input.addEventListener('keydown', (e) => {
				if (e.key === 'Enter') {
					e.preventDefault();
					// Fire-and-forget: persist the renamed title; errors are handled within saveTitle.
					void saveTitle();
				} else if (e.key === 'Escape') {
					finished = true; // prevent the upcoming blur from saving
					title.show();
					input.remove();
				}
			});
		});

		// Project badge (only shown when a project is linked)
		if (currentSession?.projectPath && this.plugin.projectManager) {
			const badge = leftSection.createSpan({
				cls: 'gemini-agent-project-badge',
			});
			const iconSpan = badge.createSpan();
			setIcon(iconSpan, 'folder-open');
			const nameSpan = badge.createSpan({ text: ' ' + t('agent.header.loading') });
			setTooltip(badge, t('agent.header.loadingProjectTooltip'));

			void this.updateProjectBadge(badge, nameSpan, currentSession.projectPath);

			badge.addEventListener('click', (e) => {
				e.stopPropagation();
				callbacks.switchProject();
			});
		}

		// Model config badge (if non-default settings)
		if (currentSession?.modelConfig) {
			const hasCustomSettings =
				currentSession.modelConfig.model ||
				currentSession.modelConfig.provider ||
				currentSession.modelConfig.promptTemplate;

			if (hasCustomSettings) {
				// The tooltip line and the badge label below show the same template
				// name, so it is derived once — the two copies had already drifted to
				// different fallbacks for a path with no usable file name. Only a
				// trailing `.md` is stripped, so a template whose name contains `.md`
				// earlier on keeps it.
				const promptTemplate = currentSession.modelConfig.promptTemplate;
				const promptName = promptTemplate
					? promptTemplate.split('/').pop()?.replace(/\.md$/i, '').trim() || t('agent.header.promptBadgeFallback')
					: null;

				// Build detailed tooltip
				const tooltipParts: string[] = [];

				const pinnedProvider = currentSession.modelConfig.provider;
				if (pinnedProvider && PROVIDERS[pinnedProvider]) {
					tooltipParts.push(t('agent.header.tooltipProvider', { value: t(PROVIDER_SHORT_LABEL_KEY[pinnedProvider]) }));
				}
				if (currentSession.modelConfig.model) {
					tooltipParts.push(t('agent.header.tooltipModel', { value: currentSession.modelConfig.model }));
				}
				if (promptName) {
					tooltipParts.push(t('agent.header.tooltipPrompt', { value: promptName }));
				}

				// Show just the prompt template name if present, otherwise show icon
				if (promptName) {
					leftSection.createSpan({
						cls: 'gemini-agent-prompt-badge',
						text: promptName,
						attr: {
							title: tooltipParts.join('\n'),
						},
					});
				} else {
					// Show settings icon for other custom settings
					const settingsIndicator = leftSection.createSpan({
						cls: 'gemini-agent-settings-indicator',
						attr: {
							title: tooltipParts.join('\n'),
						},
					});
					setIcon(settingsIndicator, 'sliders-horizontal');
				}
			}
		}

		// Right section: Hamburger menu
		const rightSection = sessionHeader.createDiv({ cls: 'gemini-agent-header-right' });

		const menuBtn = rightSection.createEl('button', {
			cls: 'gemini-agent-btn gemini-agent-btn-icon',
			attr: { 'aria-label': t('agent.header.menuAria') },
		});
		setIcon(menuBtn, 'menu');

		menuBtn.addEventListener('click', (e) => {
			e.stopPropagation();
			const menu = new Menu();

			menu.addItem((item) => {
				item
					.setTitle(t('agent.menu.newSession'))
					.setIcon('plus')
					.onClick(() => callbacks.createNewSession());
			});
			menu.addItem((item) => {
				item
					.setTitle(t('agent.menu.browseSessions'))
					.setIcon('list')
					.onClick(() => callbacks.showSessionList());
			});
			menu.addSeparator();
			if (this.plugin.projectManager) {
				menu.addItem((item) => {
					item
						.setTitle(currentSession?.projectPath ? t('agent.menu.switchProject') : t('agent.menu.linkProject'))
						.setIcon('folder-open')
						.onClick(() => callbacks.switchProject());
				});
			}
			menu.addItem((item) => {
				item
					.setTitle(t('agent.menu.sessionSettings'))
					.setIcon('settings')
					.onClick(() => callbacks.showSessionSettings());
			});

			menu.showAtMouseEvent(e);
		});
	}

	/**
	 * Creates the input area with paste/keyboard handlers
	 */
	createInputArea(
		container: HTMLElement,
		callbacks: UICallbacks
	): {
		userInput: HTMLDivElement;
		sendButton: HTMLButtonElement;
		planModeButton: HTMLButtonElement;
		imagePreviewContainer: HTMLElement;
	} {
		// Image preview container (shows thumbnails of attached images)
		const imagePreviewContainer = container.createDiv({ cls: 'gemini-agent-image-preview' });

		// Row container for input + send button
		const inputRow = container.createDiv({ cls: 'gemini-agent-input-row' });

		// Create contenteditable div for rich input
		const userInput = inputRow.createDiv({
			cls: 'gemini-agent-input gemini-agent-input-rich',
			attr: {
				contenteditable: 'true',
				'data-placeholder': t('agent.input.placeholder'),
			},
		});

		// Quiet-when-off, loud-when-armed: at rest this is a borderless icon; when
		// active it becomes an accent pill that reveals the "Plan" label (the label
		// is hidden via CSS until then, so it costs no horizontal space at rest).
		const planModeButton = inputRow.createEl('button', {
			cls: 'clickable-icon gemini-agent-plan-btn',
			attr: { 'aria-label': t('agent.planMode.toggleAria') },
		});
		const planIcon = planModeButton.createSpan({ cls: 'gemini-agent-plan-btn-icon' });
		setIcon(planIcon, 'list-checks');
		planModeButton.createSpan({ cls: 'gemini-agent-plan-btn-label', text: t('agent.planMode.label') });

		planModeButton.addEventListener('click', () => {
			callbacks.togglePlanMode();
		});

		// Tap target for the skill picker. Typing `/` into an empty input does the
		// same thing, but that's undiscoverable — and unreliable on some mobile
		// keyboards — so the picker gets a visible button too (#1661).
		const skillButton = inputRow.createEl('button', {
			cls: 'clickable-icon gemini-agent-skill-btn',
			attr: { 'aria-label': t('agent.input.skillPickerAria') },
		});
		setIcon(skillButton, 'wand-sparkles');
		skillButton.addEventListener('click', () => {
			void callbacks.showSkillPicker('button');
		});

		const sendButton = inputRow.createEl('button', {
			cls: 'gemini-agent-btn gemini-agent-btn-primary gemini-agent-send-btn',
			attr: { 'aria-label': t('agent.input.sendAria') },
		});
		setIcon(sendButton, 'play');

		this.wireInputKeyboard(userInput, callbacks);
		this.wireInputDragAndDrop(userInput, callbacks);
		this.wireInputPaste(userInput, callbacks);
		this.wireSendButton(sendButton, callbacks);

		return { userInput, sendButton, planModeButton, imagePreviewContainer };
	}

	/**
	 * Wires the input's keyboard handling: Enter-to-send (with the IME
	 * composition guard) on keydown, and the `@` file mention and `/` skill
	 * picker on input.
	 */
	private wireInputKeyboard(userInput: HTMLDivElement, callbacks: UICallbacks): void {
		userInput.addEventListener('keydown', (e) => {
			// Prevent submission if IME composition is active (for Chinese/Japanese/etc)
			if (e.isComposing) {
				return;
			}

			if (e.key === 'Enter' && !e.shiftKey) {
				e.preventDefault();
				// Fire-and-forget: sending is driven by the UI; the send path handles its own errors.
				void callbacks.sendMessage();
			}
		});

		// The pickers trigger on the inserted text rather than keydown: Android
		// virtual keyboards report almost every keydown as `key: 'Unidentified'`,
		// so an `e.key === '@'` check never matches there (#1661). Some of those
		// keyboards also deliver the character inside a composition run whose
		// `data` is the whole run, so composition inserts count too, matched on
		// the trailing character. Programmatic inserts (paste, skill tokens,
		// example prompts) don't fire `input`, so they can't trigger a picker.
		// A plain `Event('input')` dispatched by another plugin or script carries
		// no `inputType`, so the check below skips it (#1675). We test the field
		// rather than the class: Obsidian 1.16 deprecated `UIEvent.instanceOf`,
		// and a bare `instanceof InputEvent` fails for events from a popout
		// window on the older Obsidian versions we still support.
		userInput.addEventListener('input', (event) => {
			const e = event as Partial<InputEvent>;
			if (e.inputType !== 'insertText' && e.inputType !== 'insertCompositionText') return;
			const data = e.data ?? '';

			if (data.endsWith('@')) {
				// The @ is already in the DOM. If the user picks a file, the picker
				// removes it before attaching; if they dismiss it, it stays as text.
				void callbacks.showFileMention();
			} else if (data.endsWith('/')) {
				// Slash command only when the / is the whole input, not mid-sentence.
				// trimEnd, not trim: contenteditable can report a trailing newline, but a
				// leading space would leave the token off the start of the message.
				if ((userInput.innerText || '').trimEnd() === '/') {
					void callbacks.showSkillPicker('trigger');
				}
			}
		});
	}

	/**
	 * Wires dragover/dragleave/drop on the input. A drop that resolves to vault
	 * files is routed by `routeVaultDrop`; anything else falls through to
	 * `handleExternalImageDrop`.
	 */
	private wireInputDragAndDrop(userInput: HTMLDivElement, callbacks: UICallbacks): void {
		userInput.addEventListener('dragover', (e) => {
			e.preventDefault();
			e.stopPropagation();
			userInput.addClass('gemini-agent-input-dragover');
			if (e.dataTransfer) {
				e.dataTransfer.dropEffect = 'copy';
			}
		});

		userInput.addEventListener('dragleave', (_e) => {
			userInput.removeClass('gemini-agent-input-dragover');
		});
		userInput.addEventListener('drop', (e) => {
			void (async () => {
				userInput.removeClass('gemini-agent-input-dragover');

				// --- Handle Vault File Drops ---
				const droppedFiles = this.collectVaultDropTargets(e);

				// If valid vault files were found, classify and route them
				if (droppedFiles.length > 0) {
					e.preventDefault();
					e.stopPropagation();
					await this.routeVaultDrop(droppedFiles, callbacks);
					return;
				}
				// --- End Vault File Drops ---

				await this.handleExternalImageDrop(e, callbacks);
			})();
		});
	}

	/**
	 * Resolves a drop's dataTransfer payload to vault files and folders,
	 * deduplicated by path. Electron `File` objects (a filesystem drag) win:
	 * internal text links are parsed only when the drop carried no resolvable
	 * filesystem file, because Obsidian sometimes puts both in the same drop.
	 */
	private collectVaultDropTargets(e: DragEvent): (TFile | TFolder)[] {
		const droppedFiles: (TFile | TFolder)[] = [];

		// Debug: log all dataTransfer types and data
		if (e.dataTransfer) {
			this.plugin.logger.debug('[AgentViewUI] Drop event dataTransfer types:', Array.from(e.dataTransfer.types));
			for (const type of Array.from(e.dataTransfer.types)) {
				if (type !== 'Files') {
					this.plugin.logger.debug(`[AgentViewUI] dataTransfer[${type}]:`, e.dataTransfer.getData(type));
				}
			}
			if (e.dataTransfer.files?.length) {
				this.plugin.logger.debug(
					'[AgentViewUI] dataTransfer files:',
					Array.from(e.dataTransfer.files).map((f) => ({
						name: f.name,
						type: f.type,
						size: f.size,
						// `.path` is an Electron extension on File that exposes the full filesystem path
						path: (f as File & { path?: string }).path,
					}))
				);
			}
		}

		// Helper to resolve path to file/folder
		const resolvePath = (path: string): TFile | TFolder | null => {
			const abstractFile = this.app.vault.getAbstractFileByPath(path);
			if (abstractFile instanceof TFile || abstractFile instanceof TFolder) {
				return abstractFile;
			}
			// Try to resolve as a link (closest match)
			const resolved = this.app.metadataCache.getFirstLinkpathDest(path, '');
			return resolved;
		};

		// 1. Check for File objects (Electron drag from file system)
		if (e.dataTransfer?.files?.length) {
			const adapter = this.app.vault.adapter;
			if (adapter && 'basePath' in adapter) {
				const basePath = (adapter as { basePath: string }).basePath;
				// Normalize slashes for cross-platform consistency (Windows backslashes vs POSIX)
				// Using explicit replace instead of normalizePath which is intended for vault-relative paths.
				// Any trailing separator is stripped so the containment check below sees a bare folder
				// path — isPathInFolder appends its own '/' and matches nothing when given one (#1374).
				const normalizedBase = basePath.replace(/\\/g, '/').replace(/\/+$/, '');

				for (const file of Array.from(e.dataTransfer.files)) {
					// `.path` is an Electron extension on File that provides the full filesystem path
					const rawPath = (file as File & { path?: string }).path;

					if (rawPath && typeof rawPath === 'string') {
						const normalizedRaw = rawPath.replace(/\\/g, '/');

						// Root-anchored: a bare startsWith also matched sibling folders that merely
						// share the prefix (a drop from `<vault>-backup/Archive/a.md` resolved to the
						// vault's own `Archive/a.md`).
						if (isPathInFolder(normalizedRaw, normalizedBase)) {
							let relPath = normalizedRaw.substring(normalizedBase.length);
							if (relPath.startsWith('/')) relPath = relPath.substring(1);

							const validFile = resolvePath(relPath);
							if (validFile) {
								droppedFiles.push(validFile);
							} else {
								this.plugin.logger.debug(`[AgentViewUI] Failed to resolve dropped file path: ${relPath}`);
							}
						}
					}
				}
			}
		}

		// 2. Check for Text links (Obsidian internal drag)
		// Skip internal link parsing if we already found filesystem files to prevent double-counting
		// (Obsidian sometimes puts both File objects and text links in the same drop)
		if (droppedFiles.length === 0 && e.dataTransfer) {
			const text = e.dataTransfer.getData('text/plain');
			if (text) {
				const lines = text.split('\n');
				for (const line of lines) {
					const trimmed = line.trim();
					if (!trimmed) continue;

					// Check Obsidian URI: obsidian://open?vault=...&file=...
					if (trimmed.startsWith('obsidian://')) {
						try {
							const url = new URL(trimmed);
							const filePath = url.searchParams.get('file');
							if (filePath) {
								const decoded = decodeURIComponent(filePath);
								const resolved = resolvePath(decoded);
								if (resolved) {
									droppedFiles.push(resolved);
								} else {
									this.plugin.logger.debug(`[AgentViewUI] Failed to resolve obsidian URI file param: ${decoded}`);
								}
							}
						} catch {
							this.plugin.logger.debug(`[AgentViewUI] Failed to parse obsidian URI: ${trimmed}`);
						}
						continue;
					}

					// Check Wikilink: [[Path|Name]] or [[Path]]
					const wikiMatch = trimmed.match(/^\[\[(.*?)(\|.*)?\]\]$/);
					if (wikiMatch) {
						const resolved = resolvePath(wikiMatch[1]);
						// Note: getFirstLinkpathDest only resolves TFile, so folders linked this way won't be resolved
						if (resolved) {
							droppedFiles.push(resolved);
						} else {
							this.plugin.logger.debug(`[AgentViewUI] Failed to resolve wikilink: ${wikiMatch[1]}`);
						}
						continue;
					}

					// Check Markdown Link: [Name](Path)
					const mdMatch = trimmed.match(/^\[(.*?)\]\((.*?)\)$/);
					if (mdMatch) {
						try {
							const path = decodeURIComponent(mdMatch[2]);
							const resolved = resolvePath(path);
							// Note: getFirstLinkpathDest only resolves TFile, so folders linked this way won't be resolved
							if (resolved) {
								droppedFiles.push(resolved);
							} else {
								this.plugin.logger.debug(`[AgentViewUI] Failed to resolve markdown link: ${path}`);
							}
						} catch {
							// Ignore decoding errors
							this.plugin.logger.debug(`[AgentViewUI] Failed to decode markdown link path: ${mdMatch[2]}`);
						}
						continue;
					}

					// Fallback: try resolving as a plain vault path
					const plainResolved = resolvePath(trimmed);
					if (plainResolved) {
						droppedFiles.push(plainResolved);
					} else {
						this.plugin.logger.debug(`[AgentViewUI] Could not resolve dropped text as vault path: ${trimmed}`);
					}
				}
			}
		}
		// Deduplicate files
		return [...new Map(droppedFiles.map((f) => [f.path, f])).values()];
	}

	/**
	 * Classifies resolved vault drop targets and routes them: text files become
	 * context chips, Gemini-supported binaries (and SVGs) become inline
	 * attachments, and anything else is reported as unsupported.
	 */
	private async routeVaultDrop(droppedFiles: (TFile | TFolder)[], callbacks: UICallbacks): Promise<void> {
		// Filter out system folders and excluded files
		const filteredFiles = droppedFiles.filter((f) => !shouldExcludePathForPlugin(f.path, this.plugin));

		if (filteredFiles.length === 0) {
			if (droppedFiles.length > 0) {
				new Notice(t('agent.attachments.droppedExcluded'), 3000);
			}
			return;
		}

		// Expand folders → collect all child TFiles recursively, pruning
		// any subtree that lives inside the plugin state folder or `.obsidian`.
		const allTFiles: TFile[] = [];
		for (const file of filteredFiles) {
			if (file instanceof TFolder) {
				allTFiles.push(
					...collectFilesFromFolder(file, {
						prune: (item) => shouldExcludePathForPlugin(item.path, this.plugin),
					})
				);
			} else if (file instanceof TFile) {
				allTFiles.push(file);
			}
		}

		// Deduplicate again after folder expansion
		const dedupedFiles = [...new Map(allTFiles.map((f) => [f.path, f])).values()];

		// Classify each file
		const textFiles: TFile[] = [];
		// Binary + SVG both inline as base64; SVG is rasterized to PNG first.
		const binaryFiles: TFile[] = [];
		const unsupportedExts: string[] = [];

		for (const file of dedupedFiles) {
			const result = classifyFile(file.extension);
			switch (result.category) {
				case FileCategory.TEXT:
					textFiles.push(file);
					break;
				case FileCategory.GEMINI_BINARY:
				case FileCategory.SVG:
					binaryFiles.push(file);
					break;
				case FileCategory.UNSUPPORTED:
					unsupportedExts.push(`.${file.extension}`);
					break;
			}
		}

		// Route text files → context chips
		if (textFiles.length > 0) {
			callbacks.handleDroppedFiles(textFiles);
		}

		// Route binary files → inline attachments
		let binaryCount = 0;
		let cumulativeSize = this.getCurrentAttachmentSize(callbacks);
		const sizeLimitExceeded: string[] = [];

		for (const file of binaryFiles) {
			const result = await attachVaultBinaryFile(this.app, file, cumulativeSize, this.plugin.logger);
			switch (result.kind) {
				case 'ok':
					callbacks.addAttachment(result.attachment);
					cumulativeSize += result.bytes;
					binaryCount++;
					break;
				case 'too-large':
					sizeLimitExceeded.push(file.name);
					break;
				case 'raster-failed':
					unsupportedExts.push(`.${file.extension}`);
					break;
				case 'read-failed':
					this.plugin.logger.error(`Failed to read binary file ${file.path}:`, result.error);
					new Notice(t('agent.attachments.attachFailed', { name: file.name }));
					break;
			}
		}

		// Show notices
		const parts: string[] = [];
		if (textFiles.length > 0) {
			parts.push(
				textFiles.length === 1
					? t('agent.attachments.textFileAddedOne')
					: t('agent.attachments.textFilesAdded', { count: textFiles.length })
			);
		}
		if (binaryCount > 0) {
			parts.push(
				binaryCount === 1
					? t('agent.attachments.fileAttachedOne')
					: t('agent.attachments.filesAttached', { count: binaryCount })
			);
		}
		if (parts.length > 0) {
			new Notice(parts.join(', '), 3000);
		}

		if (sizeLimitExceeded.length > 0) {
			new Notice(
				sizeLimitExceeded.length === 1
					? t('agent.attachments.skippedSizeOne', { files: sizeLimitExceeded.join(', ') })
					: t('agent.attachments.skippedSize', {
							count: sizeLimitExceeded.length,
							files: sizeLimitExceeded.join(', '),
						}),
				5000
			);
		}

		if (unsupportedExts.length > 0) {
			const uniqueExts = [...new Set(unsupportedExts)];
			new Notice(
				uniqueExts.length === 1
					? t('agent.attachments.skippedUnsupportedOne', { exts: uniqueExts.join(', ') })
					: t('agent.attachments.skippedUnsupported', { exts: uniqueExts.join(', ') }),
				4000
			);
		}
	}

	/**
	 * Handles a drop that resolved to no vault files: images from external
	 * sources (browser, desktop) become inline attachments.
	 */
	private async handleExternalImageDrop(e: DragEvent, callbacks: UICallbacks): Promise<void> {
		// Non-vault drops: handle images from external sources (browser, desktop)
		const files = e.dataTransfer?.files;
		const fileArray = files?.length ? Array.from(files) : [];
		const hasImages = fileArray.some((file) => isSupportedImageType(file.type) || this.isSvgFile(file));

		// Only prevent default behavior if we have images to handle
		if (!hasImages) {
			const unsupportedImages = fileArray.filter(
				(file) => file.type?.startsWith('image/') && !isSupportedImageType(file.type)
			);
			if (unsupportedImages.length > 0) {
				new Notice(t('agent.attachments.unsupportedImageFormat'));
			}
			return;
		}

		e.preventDefault();
		e.stopPropagation();

		// Process all supported images from non-vault sources
		const { imagesProcessed, unsupportedCount } = await this.processAttachmentFiles(fileArray, callbacks);

		this.notifyAttachmentOutcome(imagesProcessed, unsupportedCount);
	}

	/**
	 * The one notice policy for an attachment drop or paste (#1799), so the two
	 * surfaces tell the user the same thing for the same result. Attached
	 * images are announced; skipped ones get the format guidance, as a count
	 * when some images were attached and as a plain sentence when none were.
	 */
	private notifyAttachmentOutcome(imagesProcessed: number, unsupportedCount: number): void {
		if (imagesProcessed > 0) {
			new Notice(
				imagesProcessed === 1
					? t('agent.attachments.imageAttachedOne')
					: t('agent.attachments.imagesAttached', { count: imagesProcessed })
			);
		}
		if (unsupportedCount === 0) return;
		new Notice(
			imagesProcessed === 0
				? t('agent.attachments.unsupportedImageFormat')
				: t('agent.attachments.imagesSkippedUnsupportedHint', { count: unsupportedCount })
		);
	}

	/**
	 * Wires the paste handler: clipboard images become inline attachments,
	 * otherwise the clipboard text is inserted as plain text.
	 */
	private wireInputPaste(userInput: HTMLDivElement, callbacks: UICallbacks): void {
		userInput.addEventListener('paste', (e) => {
			void (async () => {
				// Check for image files in clipboard
				let imagesProcessed = 0;
				let unsupportedCount = 0;
				if (e.clipboardData?.files?.length) {
					// Prevent default once when the first image/SVG is accepted.
					({ imagesProcessed, unsupportedCount } = await this.processAttachmentFiles(
						Array.from(e.clipboardData.files),
						callbacks,
						{ onFirstImage: () => e.preventDefault() }
					));
				}

				this.notifyAttachmentOutcome(imagesProcessed, unsupportedCount);

				// If images were processed, skip text handling
				if (imagesProcessed > 0) return;

				// No images found, handle as text paste
				e.preventDefault();

				let text = '';

				// Method 1: Try standard clipboardData (works in main window)
				if (e.clipboardData && e.clipboardData.getData) {
					try {
						text = e.clipboardData.getData('text/plain') || '';
					} catch (err) {
						// Clipboard access might fail in popout
						this.plugin.logger.debug('Standard clipboard access failed:', err);
					}
				}

				// Method 2: If no text yet, try the async Clipboard API
				// This might work better in popout windows
				if (!text && navigator.clipboard && navigator.clipboard.readText) {
					try {
						text = await navigator.clipboard.readText();
					} catch (err) {
						this.plugin.logger.warn('All paste methods failed:', err);
						new Notice(t('agent.input.pasteFailed'));
						return;
					}
				}

				// If we got text, insert it
				if (text) {
					insertTextAtCursor(userInput, text);
				}
			})();
		});
	}

	/**
	 * Wires the send button, which doubles as the stop button mid-turn.
	 */
	private wireSendButton(sendButton: HTMLButtonElement, callbacks: UICallbacks): void {
		sendButton.addEventListener('click', () => {
			if (sendButton.hasClass('gemini-agent-stop-btn')) {
				callbacks.stopAgentLoop();
			} else {
				// Fire-and-forget: sending is driven by the UI; the send path handles its own errors.
				void callbacks.sendMessage();
			}
		});
	}

	/**
	 * Creates the progress bar
	 */

	/**
	 * Compute the cumulative base64 byte size of all existing attachments.
	 */
	private getCurrentAttachmentSize(callbacks: UICallbacks): number {
		return estimateAttachmentBytes(callbacks.getAttachments());
	}

	/**
	 * Whether an external (non-vault) File is an SVG/SVGZ that needs rasterization.
	 * Checks MIME type and, for `.svgz` (which may arrive with a gzip or empty
	 * type), the filename extension.
	 */
	private isSvgFile(file: File): boolean {
		return file.type === 'image/svg+xml' || /\.svgz?$/i.test(file.name);
	}
	/**
	 * Rasterize an external SVG/SVGZ File to a PNG inline attachment and add it.
	 * The budget is what remains of the shared inline-data limit after the
	 * caller's current total (`GEMINI_INLINE_DATA_LIMIT - cumulativeSize`); the
	 * rasterized PNG is a decoded bitmap that can dwarf the small source file, so
	 * the converted payload — not `file.size` — is what has to fit (#1430).
	 * Returns the attachment's decoded byte count on success, `null` on
	 * rasterization failure (the caller counts it as unsupported), and
	 * `'too-large'` when the converted payload exceeds the budget.
	 */
	private async attachExternalSvgFile(
		file: File,
		callbacks: UICallbacks,
		budgetBytes: number
	): Promise<number | 'too-large' | null> {
		try {
			const buffer = await file.arrayBuffer();
			const isSvgz = /\.svgz$/i.test(file.name) || file.type === 'application/gzip';
			const base64 = await rasterizeSvg(buffer, isSvgz, budgetBytes);
			const attachment: InlineAttachment = {
				base64,
				mimeType: 'image/png',
				id: generateAttachmentId(),
				fileName: file.name || undefined,
			};
			callbacks.addAttachment(attachment);
			return base64DecodedBytes(base64);
		} catch (err) {
			if (err instanceof SvgTooLargeError) return 'too-large';
			this.plugin.logger.error('Failed to rasterize external SVG:', err);
			return null;
		}
	}

	/**
	 * Process a list of external (non-vault) files as image/SVG inline attachments.
	 *
	 * Shared by the external-drop and clipboard-paste handlers, which ran a
	 * near-identical per-file loop. Per file it runs: `isSupportedImageType` →
	 * cumulative-size check against `GEMINI_INLINE_DATA_LIMIT` (breaks on
	 * overflow) → `fileToBase64` → build `InlineAttachment` → `addAttachment` →
	 * bump counters, with an `isSvgFile` branch delegating to
	 * `attachExternalSvgFile` (rasterization against the remaining budget; the
	 * rasterized payload — not the source file — is what must fit, #1430) and a
	 * trailing `else if (image/*) unsupportedCount++`. The running total counts
	 * decoded payload bytes in both branches. The distinct post-loop notice
	 * logic stays in each caller.
	 *
	 * The paste-only `e.preventDefault()` is parameterized via
	 * `opts.onFirstImage`, invoked the first time an image or SVG is accepted
	 * (before the accepted item is processed); drop passes no callback.
	 */
	private async processAttachmentFiles(
		files: File[],
		callbacks: UICallbacks,
		opts?: { onFirstImage?: () => void }
	): Promise<{ imagesProcessed: number; unsupportedCount: number }> {
		let imagesProcessed = 0;
		let unsupportedCount = 0;
		// Gate onFirstImage on its own flag rather than `imagesProcessed === 0`,
		// so it still fires exactly once if an earlier accepted item fails to
		// process (a rejected `fileToBase64` or a failed SVG rasterization leaves
		// `imagesProcessed` at 0). It fires the first time an item passes the
		// size check and enters processing.
		let firstImageNotified = false;
		let cumulativeSize = this.getCurrentAttachmentSize(callbacks);
		const notifyFirstImage = () => {
			if (!firstImageNotified) {
				firstImageNotified = true;
				opts?.onFirstImage?.();
			}
		};
		for (const file of files) {
			if (isSupportedImageType(file.type)) {
				if (cumulativeSize + file.size > GEMINI_INLINE_DATA_LIMIT) {
					new Notice(t('agent.attachments.sizeLimitReached'));
					break;
				}
				notifyFirstImage();
				try {
					const base64 = await fileToBase64(file);
					const attachment: InlineAttachment = {
						base64,
						mimeType: getMimeType(file),
						id: generateAttachmentId(),
					};
					callbacks.addAttachment(attachment);
					// Both branches count the decoded payload, so the running total
					// is one formula regardless of attachment kind (#1430).
					cumulativeSize += base64DecodedBytes(base64);
					imagesProcessed++;
				} catch (err) {
					this.plugin.logger.error('Failed to process attachment image:', err);
					new Notice(t('agent.attachments.imageAttachFailed'));
				}
			} else if (this.isSvgFile(file)) {
				// External SVG/SVGZ — rasterize to PNG before inlining. The gate and
				// the running total both hold for the converted payload, not the
				// source file size (#1430).
				notifyFirstImage();
				const result = await this.attachExternalSvgFile(file, callbacks, GEMINI_INLINE_DATA_LIMIT - cumulativeSize);
				if (typeof result === 'number') {
					cumulativeSize += result;
					imagesProcessed++;
				} else if (result === 'too-large') {
					new Notice(t('agent.attachments.sizeLimitReached'));
					break;
				} else {
					unsupportedCount++;
				}
			} else if (file.type.startsWith('image/')) {
				unsupportedCount++;
			}
		}
		return { imagesProcessed, unsupportedCount };
	}

	/**
	 * Asynchronously loads project info and updates the project badge.
	 * Skips the update if the badge has been detached (e.g., session changed).
	 */
	private async updateProjectBadge(badge: HTMLElement, nameSpan: HTMLSpanElement, projectPath: string): Promise<void> {
		try {
			const project = await this.plugin.projectManager?.getProject(projectPath);
			if (!badge.isConnected) return;
			const projectName = project?.config.name || projectPath;
			nameSpan.textContent = ` ${projectName}`;
			setTooltip(badge, t('agent.header.projectTooltip', { name: projectName, path: projectPath }));
		} catch (error) {
			// Never leave the badge stuck on "Loading..." if resolution fails.
			this.plugin.logger.warn('Failed to load project for badge:', error);
			if (!badge.isConnected) return;
			nameSpan.textContent = ' ' + t('agent.project.none');
			setTooltip(badge, t('agent.header.linkProjectTooltip'));
		}
	}
}
