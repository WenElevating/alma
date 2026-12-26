import { isBuiltin } from 'node:module';
import { createHash } from 'node:crypto';
import { readFile, readdir, realpath } from 'node:fs/promises';
import { join, relative, resolve, dirname, isAbsolute, sep } from 'node:path';
import ts from 'typescript';

export const root = resolve(import.meta.dirname, '..');
export const digest = bytes => createHash('sha256').update(bytes).digest('hex');

/** Reject runtime and type dependencies outside this package, including hidden relative links. */
export function checkImport(file, specifier) {
    const protocol = file.startsWith('protocol/src/');
    if (specifier.startsWith('.')) {
        const base = protocol ? join(root, 'protocol/src') : root;
        const child = relative(base, resolve(root, dirname(file), specifier));
        if (!isAbsolute(child) && child !== '..' && !child.startsWith('..' + sep)) return;
    } else if (!protocol && (isBuiltin(specifier) || ['react', 'react-dom/client', 'ws'].includes(specifier))) {
        return;
    }
    throw new Error('Gateway import outside boundary: ' + file + ' -> ' + specifier);
}

/** Fingerprint actual inputs, including files not yet committed and browser/worker sources. */
export async function checkedSource(includeTests = false) {
    const files = ['package.json', 'LICENSE', 'tsconfig.json', 'scripts/build.mjs', 'scripts/boundary.mjs'];
    for (const dir of ['src', 'protocol/src', 'protocol/schema', ...(includeTests ? ['test', 'protocol/test'] : [])]) {
        for (const name of await readdir(join(root, dir), { recursive: true })) {
            if (/\.(?:ts|tsx|mjs|json)$/.test(name)) files.push(dir + '/' + name.split(sep).join('/'));
        }
    }
    const hash = createHash('sha256');
    const realRoot = await realpath(root);
    for (const file of files.sort()) {
        const path = join(root, file);
        if ((await realpath(path)) !== join(realRoot, file)) throw new Error('Unexpected symlink: ' + file);
        const bytes = await readFile(path);
        if (!file.startsWith('test/') && !file.startsWith('protocol/test/')) {
            hash.update(file).update('\0').update(digest(bytes));
        }
        if (!file.endsWith('.json') && file !== 'LICENSE' && !file.startsWith('scripts/')) {
            const ast = ts.createSourceFile(file, bytes.toString('utf8'), ts.ScriptTarget.Latest);
            const visit = node => {
                let spec;
                if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) spec = node.moduleSpecifier;
                if (ts.isImportTypeNode(node)) spec = node.argument.literal;
                if (
                    ts.isCallExpression(node) &&
                    (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
                ) {
                    spec = node.arguments[0];
                    if (!spec || !ts.isStringLiteral(spec)) throw new Error('Dynamic gateway import: ' + file);
                }
                if (spec && ts.isStringLiteral(spec)) checkImport(file, spec.text);
                ts.forEachChild(node, visit);
            };
            visit(ast);
        }
    }
    return hash.digest('hex');
}
