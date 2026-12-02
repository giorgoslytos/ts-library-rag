import * as path from "node:path";
import {
  ModuleKind,
  ModuleResolutionKind,
  SymbolFlags,
  type API,
  type Checker,
  type Project,
  type Symbol as TSSymbol,
} from "typescript/async";
import type { Node, SourceFile } from "typescript/ast";
import * as AST from "typescript/ast/is";
import type { CodeRelationship, GraphSymbolKind } from "./RelationshipGraph.js";

interface SymbolReference {
  readonly filePath: string;
  readonly name: string;
  readonly qualifiedName: string;
  readonly kind: GraphSymbolKind;
}

interface PendingRelationship {
  readonly source: SymbolReference;
  readonly targetNode: Node;
  readonly relation: CodeRelationship["relation"];
}

const canonicalPath = (filePath: string): string =>
  path.resolve(filePath).toLowerCase();

const moduleReference = (filePath: string): SymbolReference => ({
  filePath: path.resolve(filePath),
  name: path.basename(filePath, path.extname(filePath)),
  qualifiedName: path.resolve(filePath),
  kind: "module",
});

const declarationDescriptor = (
  node: Node,
  sourceFile: SourceFile,
): { readonly name: string; readonly kind: GraphSymbolKind } | undefined => {
  if (AST.isFunctionDeclaration(node)) {
    return node.name ? { name: node.name.text, kind: "function" } : undefined;
  }
  if (AST.isMethodDeclaration(node)) {
    return { name: node.name.getText(sourceFile), kind: "method" };
  }
  if (AST.isConstructorDeclaration(node)) {
    return { name: "constructor", kind: "constructor" };
  }
  if (AST.isClassDeclaration(node)) {
    return node.name ? { name: node.name.text, kind: "class" } : undefined;
  }
  if (AST.isInterfaceDeclaration(node)) {
    return { name: node.name.text, kind: "interface" };
  }
  if (AST.isTypeAliasDeclaration(node)) {
    return { name: node.name.text, kind: "type" };
  }
  if (AST.isEnumDeclaration(node)) {
    return { name: node.name.text, kind: "enum" };
  }
  if (AST.isModuleDeclaration(node)) {
    return { name: node.name.getText(sourceFile), kind: "module" };
  }
  if (AST.isVariableDeclaration(node) && AST.isIdentifier(node.name)) {
    const isFunction =
      node.initializer !== undefined &&
      (AST.isArrowFunction(node.initializer) ||
        AST.isFunctionExpression(node.initializer));
    return {
      name: node.name.text,
      kind: isFunction ? "function" : "variable",
    };
  }
  if (AST.isPropertyDeclaration(node)) {
    return { name: node.name.getText(sourceFile), kind: "property" };
  }
  return undefined;
};

const referenceFromDeclaration = (
  declaration: Node,
  allowedFiles?: ReadonlySet<string>,
): SymbolReference | undefined => {
  const sourceFile = declaration.getSourceFile();
  const filePath = path.resolve(sourceFile.fileName);
  if (allowedFiles && !allowedFiles.has(canonicalPath(filePath))) return undefined;

  const descriptor = declarationDescriptor(declaration, sourceFile);
  if (!descriptor) return undefined;

  const parts: string[] = [];
  let current: Node | undefined = declaration;
  while (current && !AST.isSourceFile(current)) {
    const parentDescriptor = declarationDescriptor(current, sourceFile);
    if (parentDescriptor) parts.unshift(parentDescriptor.name);
    current = current.parent;
  }

  return {
    filePath,
    name: descriptor.name,
    qualifiedName: parts.join("."),
    kind: descriptor.kind,
  };
};

const enclosingReference = (
  node: Node,
  sourceFile: SourceFile,
): SymbolReference => {
  let current: Node | undefined = node;
  while (current && !AST.isSourceFile(current)) {
    const reference = referenceFromDeclaration(
      current,
    );
    if (reference) return reference;
    current = current.parent;
  }
  return moduleReference(sourceFile.fileName);
};

const bindingNodes = (node: Node): readonly Node[] => {
  if (!AST.isImportDeclaration(node) || !node.importClause) return [];
  const result: Node[] = [];
  if (node.importClause.name) result.push(node.importClause.name);

  const bindings = node.importClause.namedBindings;
  if (bindings && AST.isNamespaceImport(bindings)) {
    result.push(bindings.name);
  } else if (bindings && AST.isNamedImports(bindings)) {
    for (const specifier of bindings.elements) result.push(specifier.name);
  }
  return result;
};

const exportedBindingNodes = (node: Node): readonly Node[] => {
  if (!AST.isExportDeclaration(node) || !node.exportClause) return [];
  if (!AST.isNamedExports(node.exportClause)) return [];
  return node.exportClause.elements.map((specifier) => specifier.name);
};

const exportedDeclarationNodes = (
  node: Node,
  sourceFile: SourceFile,
): readonly Node[] => {
  const hasExportModifier = (modifiers: readonly Node[] | undefined): boolean =>
    modifiers?.some((modifier) => modifier.getText(sourceFile) === "export") ??
    false;

  if (
    (AST.isFunctionDeclaration(node) ||
      AST.isClassDeclaration(node) ||
      AST.isInterfaceDeclaration(node) ||
      AST.isTypeAliasDeclaration(node) ||
      AST.isEnumDeclaration(node)) &&
    hasExportModifier(node.modifiers)
  ) {
    return node.name ? [node.name] : [];
  }
  if (AST.isVariableStatement(node) && hasExportModifier(node.modifiers)) {
    return node.declarationList.declarations.flatMap((declaration) =>
      AST.isIdentifier(declaration.name) ? [declaration.name] : [],
    );
  }
  return [];
};

const resolveSymbolReference = async (
  inputSymbol: TSSymbol | undefined,
  checker: Checker,
  project: Project,
  allowedFiles: ReadonlySet<string>,
  cache: Map<number, Promise<SymbolReference | undefined>>,
): Promise<SymbolReference | undefined> => {
  if (!inputSymbol) return undefined;
  const existing = cache.get(inputSymbol.id);
  if (existing) return existing;

  const resolved = (async () => {
    let symbol = inputSymbol;
    if (symbol.flags & SymbolFlags.Alias) {
      symbol = await checker.getAliasedSymbol(symbol);
    }

    if (symbol.id !== inputSymbol.id) {
      const aliasedResult = cache.get(symbol.id);
      if (aliasedResult) return aliasedResult;
    }

    for (const declarationHandle of symbol.declarations) {
      const declaration = await declarationHandle.resolve(project);
      if (!declaration) continue;
      const reference = referenceFromDeclaration(declaration, allowedFiles);
      if (reference) return reference;
    }
    return undefined;
  })();
  cache.set(inputSymbol.id, resolved);
  return resolved;
};

const addRelationship = (
  relationships: Map<string, CodeRelationship>,
  source: SymbolReference,
  target: SymbolReference,
  relation: CodeRelationship["relation"],
): void => {
  const key = [
    source.filePath,
    source.qualifiedName,
    relation,
    target.filePath,
    target.qualifiedName,
  ].join("\0");
  relationships.set(key, {
    sourceFile: source.filePath,
    sourceSymbol: source.name,
    sourceQualifiedName: source.qualifiedName,
    sourceKind: source.kind,
    targetFile: target.filePath,
    targetSymbol: target.name,
    targetQualifiedName: target.qualifiedName,
    targetKind: target.kind,
    relation,
  });
};

const symbolResolutionBatchSize = 250;

export const analyzeRelationships = async (
  api: API,
  files: readonly string[],
): Promise<readonly CodeRelationship[]> => {
  const sourceFiles = files.filter((file) => /\.(?:[cm]?ts|tsx)$/i.test(file));
  if (sourceFiles.length === 0) return [];

  const allowedFiles = new Set(sourceFiles.map(canonicalPath));
  const snapshot = await api.createSnapshot({
    createPrograms: [
      {
        rootFiles: sourceFiles,
        compilerOptions: {
          noEmit: true,
          skipLibCheck: true,
          module: ModuleKind.NodeNext,
          moduleResolution: ModuleResolutionKind.NodeNext,
        },
      },
    ],
  });

  try {
    const program = snapshot.operation.createdPrograms?.[0];
    if (!program) throw new Error("TypeScript did not create an analysis program");

    const project = snapshot.getProject(program.id);
    if (!project) throw new Error("TypeScript analysis project is unavailable");

    const checker = project.checker;
    const pending: PendingRelationship[] = [];
    const symbolCache = new Map<number, Promise<SymbolReference | undefined>>();
    const moduleEdges = new Map<string, CodeRelationship>();

    for (const filePath of sourceFiles) {
      const sourceFile = await program.getSourceFile(filePath);
      if (!sourceFile) {
        throw new Error(
          `TypeScript could not load ${filePath} for relationship analysis`,
        );
      }
      const sourceModule = moduleReference(filePath);

      const visit = (node: Node): void => {
        if (AST.isCallExpression(node) || AST.isNewExpression(node)) {
          pending.push({
            source: enclosingReference(node, sourceFile),
            targetNode: node.expression,
            relation: "calls",
          });
        } else if (AST.isTypeReferenceNode(node)) {
          pending.push({
            source: enclosingReference(node, sourceFile),
            targetNode: node.typeName,
            relation: "type_reference",
          });
        } else if (AST.isHeritageClause(node)) {
          const relation = node.getText(sourceFile).trimStart().startsWith("implements")
            ? "implements"
            : "extends";
          for (const heritageType of node.types) {
            pending.push({
              source: enclosingReference(node, sourceFile),
              targetNode: AST.isTypeReferenceNode(heritageType)
                ? heritageType.typeName
                : heritageType.expression,
              relation,
            });
          }
        } else if (AST.isImportDeclaration(node)) {
          for (const binding of bindingNodes(node)) {
            pending.push({
              source: sourceModule,
              targetNode: binding,
              relation: "imports",
            });
          }
        } else if (AST.isExportDeclaration(node)) {
          for (const binding of exportedBindingNodes(node)) {
            pending.push({
              source: sourceModule,
              targetNode: binding,
              relation: "exports",
            });
          }
        } else {
          for (const binding of exportedDeclarationNodes(node, sourceFile)) {
            pending.push({
              source: sourceModule,
              targetNode: binding,
              relation: "exports",
            });
          }
        }
        node.forEachChild(visit);
      };

      visit(sourceFile);

      const moduleStatements = sourceFile.statements.filter(
        (statement) =>
          AST.isImportDeclaration(statement) || AST.isExportDeclaration(statement),
      );
      for (const statement of moduleStatements) {
        const moduleSpecifier = statement.moduleSpecifier;
        if (!moduleSpecifier || !AST.isStringLiteral(moduleSpecifier)) continue;
        const resolved = await program.getResolvedModuleFromModuleSpecifier(
          moduleSpecifier,
          sourceFile.fileName,
        );
        if (!resolved || !allowedFiles.has(canonicalPath(resolved.resolvedFileName))) {
          continue;
        }
        const target = moduleReference(resolved.resolvedFileName);
        const relation = AST.isImportDeclaration(statement) ? "imports" : "exports";
        addRelationship(moduleEdges, sourceModule, target, relation);
      }
    }

    const relationships = new Map<string, CodeRelationship>();
    for (
      let offset = 0;
      offset < pending.length;
      offset += symbolResolutionBatchSize
    ) {
      const batch = pending.slice(offset, offset + symbolResolutionBatchSize);
      const symbols = await checker.getSymbolAtLocation(
        batch.map((relationship) => relationship.targetNode),
      );
      for (let index = 0; index < batch.length; index += 1) {
        const relationship = batch[index];
        const symbol = symbols[index];
        if (!relationship || !symbol) continue;

        const target = await resolveSymbolReference(
          symbol,
          checker,
          project,
          allowedFiles,
          symbolCache,
        );
        if (target) {
          addRelationship(
            relationships,
            relationship.source,
            target,
            relationship.relation,
          );
        }
      }
    }

    for (const [key, edge] of moduleEdges) relationships.set(key, edge);
    return [...relationships.values()];
  } finally {
    await snapshot.dispose();
  }
};
