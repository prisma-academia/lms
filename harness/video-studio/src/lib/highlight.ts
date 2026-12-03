// Tiny hand-rolled syntax highlighter: a regex tokenizer per language that is
// good enough for teaching snippets (TS/JS/TSX, JSON, Python, Bash).

export type TokenKind =
	| 'plain'
	| 'keyword'
	| 'string'
	| 'number'
	| 'comment'
	| 'function'
	| 'type'
	| 'property'
	| 'punct'
	| 'variable'
	| 'flag'
	| 'literal';

export type Token = {text: string; kind: TokenKind};
export type Language = 'ts' | 'tsx' | 'js' | 'json' | 'python' | 'bash' | 'text';

const JS_KEYWORDS = new Set(
	'import export from as default const let var function return async await if else for of in while do switch case break continue new class extends implements interface type enum public private protected readonly static try catch finally throw typeof instanceof void yield satisfies keyof declare namespace'.split(
		' ',
	),
);
const JS_LITERALS = new Set(['true', 'false', 'null', 'undefined', 'this', 'super']);
const PY_KEYWORDS = new Set(
	'import from as def return async await if elif else for in while with try except finally raise class pass lambda yield not and or is global nonlocal assert del'.split(
		' ',
	),
);
const PY_LITERALS = new Set(['True', 'False', 'None', 'self']);
const BASH_KEYWORDS = new Set('if then else fi for do done while case esac function export in return local set'.split(' '));
const BASH_COMMANDS = new Set(
	'npm npx node pnpm yarn bun cd ls cat echo curl mkdir git python pip uv uvx tsx docker claude code'.split(' '),
);

type Rule = {re: RegExp; kind: TokenKind | ((m: string, rest: string, prev: Token | undefined) => TokenKind)};

const identRule = (lang: Language): Rule => ({
	re: /[A-Za-z_$][\w$]*/y,
	kind: (m, rest, prev) => {
		if (lang === 'python') {
			if (PY_KEYWORDS.has(m)) return 'keyword';
			if (PY_LITERALS.has(m)) return 'literal';
		} else if (lang === 'bash') {
			if (BASH_KEYWORDS.has(m)) return 'keyword';
			if (BASH_COMMANDS.has(m) && (!prev || (prev.kind === 'punct' && /[|&;]/.test(prev.text)))) return 'function';
			return 'plain';
		} else {
			if (JS_KEYWORDS.has(m)) return 'keyword';
			if (JS_LITERALS.has(m)) return 'literal';
		}
		if (/^\s*\(/.test(rest) || /^\s*=\s*(async\s*)?\(/.test(rest)) return 'function';
		if (prev?.text === '.' && /^\s*:/.test(rest) === false) return 'property';
		if (/^\s*\??:/.test(rest) && lang !== 'python') return 'property';
		if (/^[A-Z]/.test(m)) return 'type';
		return 'plain';
	},
});

const rulesFor = (lang: Language): Rule[] => {
	const str: Rule[] = [
		{re: /"(?:[^"\\\n]|\\.)*"?/y, kind: (_m, rest) => (lang === 'json' && /^\s*:/.test(rest) ? 'property' : 'string')},
		{re: /'(?:[^'\\\n]|\\.)*'?/y, kind: 'string'},
	];
	const num: Rule = {re: /\b\d[\d_]*(?:\.\d+)?(?:e[+-]?\d+)?\b/iy, kind: 'number'};
	const ws: Rule = {re: /\s+/y, kind: 'plain'};
	const punct: Rule = {re: /=>|===|!==|==|!=|<=|>=|&&|\|\||\?\?|\.\.\.|[{}()[\];,.:<>+\-*/%=!?&|^~@]/y, kind: 'punct'};
	switch (lang) {
		case 'json':
			// JSON plus // comments, handy for annotating request/response pairs.
			return [ws, {re: /\/\/[^\n]*/y, kind: 'comment'}, ...str, num, {re: /\b(?:true|false|null)\b/y, kind: 'literal'}, punct];
		case 'python':
			return [ws, {re: /#[^\n]*/y, kind: 'comment'}, {re: /"""[\s\S]*?(?:"""|$)/y, kind: 'string'}, {re: /[rfb]?"(?:[^"\\\n]|\\.)*"?/y, kind: 'string'}, {re: /[rfb]?'(?:[^'\\\n]|\\.)*'?/y, kind: 'string'}, {re: /@[\w.]+/y, kind: 'function'}, num, identRule(lang), punct];
		case 'bash':
			return [
				ws,
				{re: /#[^\n]*/y, kind: 'comment'},
				...str,
				{re: /\$\{?[\w@#?*]+\}?/y, kind: 'variable'},
				{re: /(?<=\s)--?[\w-]+(?:=[^\s]*)?/y, kind: 'flag'},
				num,
				identRule(lang),
				punct,
			];
		case 'text':
			return [{re: /[^\n]+/y, kind: 'plain'}, ws];
		default:
			return [
				ws,
				{re: /\/\/[^\n]*/y, kind: 'comment'},
				{re: /\/\*[\s\S]*?(?:\*\/|$)/y, kind: 'comment'},
				{re: /`(?:[^`\\]|\\[\s\S])*`?/y, kind: 'string'},
				...str,
				num,
				identRule(lang),
				punct,
			];
	}
};

export const tokenize = (code: string, lang: Language = 'ts'): Token[] => {
	const rules = rulesFor(lang);
	const tokens: Token[] = [];
	let i = 0;
	let prevSignificant: Token | undefined;
	while (i < code.length) {
		let matched = false;
		for (const rule of rules) {
			rule.re.lastIndex = i;
			const m = rule.re.exec(code);
			if (!m || m[0].length === 0) continue;
			const text = m[0];
			const rest = code.slice(i + text.length, i + text.length + 40);
			const kind = typeof rule.kind === 'function' ? rule.kind(text, rest, prevSignificant) : rule.kind;
			tokens.push({text, kind});
			if (!/^\s+$/.test(text)) prevSignificant = tokens[tokens.length - 1];
			else if (text.includes('\n')) prevSignificant = undefined;
			i += text.length;
			matched = true;
			break;
		}
		if (!matched) {
			tokens.push({text: code[i], kind: 'plain'});
			i++;
		}
	}
	return tokens;
};

/** Tokenize and split into lines (tokens spanning newlines are split). */
export const tokenizeLines = (code: string, lang: Language = 'ts'): Token[][] => {
	const lines: Token[][] = [[]];
	for (const tok of tokenize(code, lang)) {
		const parts = tok.text.split('\n');
		parts.forEach((part, idx) => {
			if (idx > 0) lines.push([]);
			if (part) lines[lines.length - 1].push({text: part, kind: tok.kind});
		});
	}
	return lines;
};

export const tokenColors = (t: {
	text: string;
	muted: string;
	accent: string;
	accent2: string;
	accent3: string;
	success: string;
	danger: string;
}): Record<TokenKind, string> => ({
	plain: t.text,
	keyword: '#C792EA',
	string: '#C3E88D',
	number: '#F78C6C',
	comment: '#7A84A8',
	function: '#82AAFF',
	type: '#FFCB6B',
	property: '#89DDFF',
	punct: '#9AA5CE',
	variable: '#F07178',
	flag: '#FFCB6B',
	literal: '#FF9CAC',
});
