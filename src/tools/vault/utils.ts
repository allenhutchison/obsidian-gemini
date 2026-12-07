import { TFile, TFolder, normalizePath } from 'obsidian';
import type { TAbstractFile } from 'obsidian';
import type { ObsidianGemini } from '../../types/plugin';
import type { ToolResult } from '../types';
import { isPathInFolder, shouldExcludePathForPlugin as shouldExcludePath } from '../../utils/file-utils';

/**
 * System-folder guard shared by the write/destructive vault tools. Returns a
 * failure `ToolResult` when `normalizedPath` lands inside a protected folder
 * (the plugin state folder or `.obsidian`), or `null` when the path is allowed.
 * Callers pass the fully-formed, tool-specific error message so each tool keeps
 * its own wording ("Cannot write to…", "Cannot delete…", etc.).
 */
export function guardExcludedPath(normalizedPath: string, plugin: ObsidianGemini, error: string): ToolResult | null {
	return shouldExcludePath(normalizedPath, plugin) ? { success: false, error } : null;
}

/**
 * Agent-scope predicate shared by the read-only vault search tools. A file is in
 * scope when it is not inside a protected system folder (the plugin state folder
 * or `.obsidian`) and — when a project is active — it lives under `projectRoot`.
 *
 * The root-anchored boundary is load-bearing: a plain prefix test with a
 * `projectRoot` of `Foo` would spuriously match `Foobar/note.md`. `isPathInFolder`
 * is what supplies it (#1402); `file` is always a `TFile`, so its extra
 * `path === folder` arm is unreachable here.
 */
export function isFileInAgentScope(file: TFile, plugin: ObsidianGemini, projectRoot: string | undefined): boolean {
	if (shouldExcludePath(file.path, plugin)) return false;
	if (projectRoot && !isPathInFolder(file.path, projectRoot)) return false;
	return true;
}

/**
 * Project-boundary predicate for the parameterized discovery tools
 * (`list_files`, `vault_semantic_search`). The two search tools hard-filter
 * candidates through `isFileInAgentScope`; these two resolve a
 * model-supplied path argument against the project-root default first, then
 * ask here whether the resolved path may be used. A path outside the active
 * project root is a boundary violation (#1506) — callers return an explicit
 * error so the model learns the boundary exists instead of silently
 * operating outside it.
 *
 * An empty/falsy `projectRoot` means no boundary: either no project is
 * active, or the project sits at the vault root (`ProjectManager` normalizes
 * that root to `''`, and the falsy guard is what keeps a vault-root project
 * from filtering everything). A falsy `path` is the vault root and is
 * therefore outside any non-empty root.
 */
export function isPathInProjectScope(path: string | undefined, projectRoot: string | undefined): boolean {
	if (!projectRoot) return true;
	if (!path) return false;
	// Reject `..` traversal segments before the prefix test. `isPathInFolder`
	// is a plain string check, so `projects/app/../private` would pass a
	// `projects/app` prefix even though it resolves outside the boundary;
	// `normalizePath` collapses slashes but does not resolve `..` (see
	// `validateGeneratedOutputPath`). Vault paths are canonical — a real
	// folder never contains `..` — so a traversal segment is by definition
	// not a path inside the project.
	if (path.split('/').includes('..')) return false;
	return isPathInFolder(path, projectRoot);
}

/**
 * Model-facing statement of the discovery scope rule for the active project,
 * folded into the `projectInstructions` system-prompt section (#1506). The
 * gate above enforces the boundary; this tells the model it exists, so the
 * model stops being the only party unaware of it. A vault-root project
 * (`rootPath: ''`) imposes no folder boundary, and the statement says so
 * rather than implying a restriction.
 */
export function projectScopeStatement(projectRoot: string): string {
	const tools = '`list_files`, `find_files_by_name`, `find_files_by_content`, and `vault_semantic_search`';
	if (!projectRoot) {
		return `The active project's root is the vault root, so file discovery tools (${tools}) can operate anywhere in the vault.`;
	}
	return (
		`The active project's root folder is \`${projectRoot}\`. File discovery tools (${tools}) ` +
		'only operate inside this folder — a path outside it is rejected with an error. Read and write tools ' +
		'can still access files anywhere in the vault when the user explicitly references them.'
	);
}

/**
 * Read a file's content for diff-context construction, swallowing errors and
 * returning an empty string. A read failure while previewing a confirmation
 * diff must not block the tool — the tool surfaces its own error at execution
 * time. Shared by the content-editing tools' `buildDiffContext` hooks.
 */
export async function safeReadFileForDiff(plugin: ObsidianGemini, file: TFile): Promise<string> {
	try {
		return await plugin.app.vault.read(file);
	} catch (error) {
		plugin.logger.warn(`Failed to read file for diff context: ${file.path}`, error);
		return '';
	}
}

/**
 * The exact text `append_content` adds to a file body: the requested suffix,
 * with a separator newline inserted when the body is non-empty, does not
 * already end in one, and the suffix does not already start with one.
 *
 * The tool needs this answer twice — once to build the confirmation diff and
 * once to perform the write — and the preview is only honest if the two agree,
 * so the policy lives here instead of in two copies that can drift.
 */
export function suffixToAppend(originalContent: string, requestedSuffix: string): string {
	const needsSeparator =
		originalContent.length > 0 && !originalContent.endsWith('\n') && !requestedSuffix.startsWith('\n');
	return needsSeparator ? '\n' + requestedSuffix : requestedSuffix;
}

/** Plain, serializable description of a vault file or folder. */
export interface VaultFileEntry {
	name: string;
	path: string;
	type: 'file' | 'folder';
	size: number | undefined;
	// wiring:keep — serialized into the directory-listing tool result the model consumes (JSON payload; no code reader by design)
	modified: number | undefined;
}

/**
 * Serialize a vault file or folder into the plain entry shape the
 * directory-listing tools return (`read_file` on a folder, `list_files`).
 * Folders carry no size/mtime, so those fields are `undefined` for them.
 */
export function toFileEntry(f: TAbstractFile): VaultFileEntry {
	const isFile = f instanceof TFile;
	return {
		name: f.name,
		path: f.path,
		type: isFile ? 'file' : 'folder',
		size: isFile ? f.stat.size : undefined,
		modified: isFile ? f.stat.mtime : undefined,
	};
}

/**
 * Helper function to resolve a path to a file with multiple fallback strategies
 * Handles paths, extensions, wikilinks, and case-insensitive searches
 *
 * @param path - The path to resolve (can be full path, filename, or wikilink)
 * @param plugin - The plugin instance
 * @param includeSuggestions - Whether to include suggestions if file not found
 * @returns Object with resolved file and optional suggestions
 */
export function resolvePathToFile(
	path: string,
	plugin: ObsidianGemini,
	includeSuggestions: boolean = false
): { file: TFile | null; suggestions?: string[] } {
	const normalizedPath = normalizePath(path);

	// Strategy 1: Try direct path lookup
	let file = plugin.app.vault.getAbstractFileByPath(normalizedPath);
	if (file && shouldExcludePath(file.path, plugin)) {
		file = null;
	}

	// Strategy 2: If not found and doesn't end with .md, try adding it
	if (!file && !normalizedPath.endsWith('.md')) {
		const candidate = plugin.app.vault.getAbstractFileByPath(normalizedPath + '.md');
		if (candidate && !shouldExcludePath(candidate.path, plugin)) {
			file = candidate;
		}
	}

	// Strategy 3: If still not found and ends with .md, try without it
	if (!file && normalizedPath.endsWith('.md')) {
		const pathWithoutExt = normalizedPath.slice(0, -3);
		const candidate = plugin.app.vault.getAbstractFileByPath(pathWithoutExt);
		if (candidate && !shouldExcludePath(candidate.path, plugin)) {
			file = candidate;
		}
	}

	// Strategy 4: If still not found, try resolving as a wikilink
	// This handles cases like "Foo Foo" which might be in "Dogs/Foo Foo.md"
	if (!file) {
		// Strip [[ and ]] if present
		let linkPath = path.replace(/^\[\[/, '').replace(/\]\]$/, '');
		// Remove .md extension if present for link resolution
		linkPath = linkPath.replace(/\.md$/, '');

		// Use Obsidian's link resolution API
		// Pass empty string as source path since we don't have context
		const resolvedFile = plugin.app.metadataCache.getFirstLinkpathDest(linkPath, '');
		if (resolvedFile && !shouldExcludePath(resolvedFile.path, plugin)) {
			file = resolvedFile;
		}
	}

	// Strategy 5: If still not found, try case-insensitive search (only for TFiles)
	if (!file) {
		const allFiles = plugin.app.vault.getFiles();
		if (allFiles && allFiles.length > 0) {
			const lowerPath = normalizedPath.toLowerCase();
			file =
				allFiles.find(
					(f) =>
						!shouldExcludePath(f.path, plugin) &&
						(f.path.toLowerCase() === lowerPath ||
							f.path.toLowerCase() === lowerPath + '.md' ||
							(lowerPath.endsWith('.md') && f.path.toLowerCase() === lowerPath.slice(0, -3)))
				) || null;
		}
	}

	// Only return TFile instances (filter out TFolder)
	// This is for file operations that specifically need files, not folders
	const tfile = file instanceof TFile ? file : null;

	// Generate suggestions if requested and file not found
	let suggestions: string[] | undefined;
	if (!tfile && includeSuggestions) {
		const allFiles = plugin.app.vault.getFiles();
		suggestions =
			allFiles && allFiles.length > 0
				? allFiles
						.filter(
							(f) =>
								!shouldExcludePath(f.path, plugin) &&
								f.name.toLowerCase().includes(path.toLowerCase().replace('.md', ''))
						)
						.slice(0, 5)
						.map((f) => f.path)
				: [];
	}

	return { file: tfile, suggestions };
}

/**
 * Helper function to resolve a path to either a file or folder
 * Similar to resolvePathToFile but returns both TFile and TFolder instances
 *
 * @param path - The path to resolve
 * @param plugin - The plugin instance
 * @param includeSuggestions - Whether to include suggestions if item not found
 * @returns Object with resolved file/folder (or null if not found), its type, and optional suggestions
 */
export function resolvePathToFileOrFolder(
	path: string,
	plugin: ObsidianGemini,
	includeSuggestions: boolean = false
): { item: TFile | TFolder | null; type: 'file' | 'folder' | null; suggestions?: string[] } {
	const normalizedPath = normalizePath(path);

	// Strategy 1: Try direct path lookup
	let item = plugin.app.vault.getAbstractFileByPath(normalizedPath);
	if (item && shouldExcludePath(item.path, plugin)) {
		item = null;
	}

	// If it's a folder, return it directly
	if (item instanceof TFolder) {
		return { item, type: 'folder' };
	}

	// If it's a file, return it directly
	if (item instanceof TFile) {
		return { item, type: 'file' };
	}

	// Strategy 2: Try file resolution strategies (with suggestions if requested)
	const { file, suggestions } = resolvePathToFile(path, plugin, includeSuggestions);
	if (file) {
		return { item: file, type: 'file' };
	}

	return { item: null, type: null, suggestions };
}
