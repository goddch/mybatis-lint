package com.mybatislint.analyzer.javaindex;

import com.github.javaparser.ast.CompilationUnit;
import com.github.javaparser.ast.ImportDeclaration;
import com.github.javaparser.ast.NodeList;
import com.github.javaparser.ast.body.BodyDeclaration;
import com.github.javaparser.ast.body.CallableDeclaration;
import com.github.javaparser.ast.body.ClassOrInterfaceDeclaration;
import com.github.javaparser.ast.body.ConstructorDeclaration;
import com.github.javaparser.ast.body.EnumDeclaration;
import com.github.javaparser.ast.body.FieldDeclaration;
import com.github.javaparser.ast.body.MethodDeclaration;
import com.github.javaparser.ast.body.Parameter;
import com.github.javaparser.ast.body.RecordDeclaration;
import com.github.javaparser.ast.body.TypeDeclaration;
import com.github.javaparser.ast.body.VariableDeclarator;
import com.github.javaparser.ast.expr.AnnotationExpr;
import com.github.javaparser.ast.expr.ArrayInitializerExpr;
import com.github.javaparser.ast.expr.Expression;
import com.github.javaparser.ast.expr.FieldAccessExpr;
import com.github.javaparser.ast.expr.MemberValuePair;
import com.github.javaparser.ast.expr.MethodCallExpr;
import com.github.javaparser.ast.expr.NameExpr;
import com.github.javaparser.ast.expr.NormalAnnotationExpr;
import com.github.javaparser.ast.expr.SingleMemberAnnotationExpr;
import com.github.javaparser.ast.expr.StringLiteralExpr;
import com.github.javaparser.ast.expr.SuperExpr;
import com.github.javaparser.ast.expr.ThisExpr;
import com.github.javaparser.ast.type.ClassOrInterfaceType;
import com.github.javaparser.ast.type.Type;

import java.nio.file.Path;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Deque;
import java.util.HashMap;
import java.util.IdentityHashMap;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import java.util.Set;

/**
 * mapper XML の statement から、どの Java メソッドを通って呼ばれているかをさかのぼるための呼び出しグラフ。
 *
 * <p>拡張機能はこれを使って、statement → Mapper のメソッド → Service → Controller(API)と
 * 呼び出し元を木の形で表示する。コンパイルもクラスパスの解決もしないので、呼び出し先の型は
 * ソースから分かる範囲(フィールド、引数、ローカル変数の宣言、import、同じパッケージ)で決める。</p>
 *
 * <ul>
 *   <li>呼び出し先の型が決まった呼び出しだけを、確かな呼び出しとして扱う。実装クラスのメソッドは、
 *       インターフェースや親クラスの同じメソッドの呼び出し元も呼び出し元に含める</li>
 *   <li>型が決まらない呼び出し({@code var} の変数、メソッドの戻り値に続く呼び出しなど)は、同じ名前・同じ引数の数の
 *       メソッドがワークスペースに 1 つしかないときだけ、「推定」として呼び出し元に含める</li>
 *   <li>{@code sqlSession.selectList("namespace.id", ...)} のように statement を文字列で呼ぶものも含める</li>
 * </ul>
 *
 * <p>グラフに入れるのは、mapper のメソッドからさかのぼれるメソッドだけ。API の入口
 * ({@code @GetMapping} など)、バッチ({@code @Scheduled})、メッセージの受け口、{@code main}、
 * URL の注釈がない Controller のメソッドには印を付ける。</p>
 */
public final class CallGraph {

    // これより多くのメソッドがさかのぼれるときは、それ以上たどらない(巨大な共通処理で表示が重くならないように)。
    private static final int MAX_METHODS = 5000;

    private static final Set<String> SQL_SESSION_METHODS = Set.of(
            "selectOne", "selectList", "selectMap", "selectCursor", "select", "insert", "update", "delete");

    private static final Map<String, String> HTTP_ANNOTATIONS = Map.of(
            "GetMapping", "GET", "PostMapping", "POST", "PutMapping", "PUT",
            "DeleteMapping", "DELETE", "PatchMapping", "PATCH");
    private static final Set<String> JAX_RS_METHODS = Set.of("GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS");
    private static final Set<String> LISTENER_ANNOTATIONS = Set.of(
            "EventListener", "TransactionalEventListener", "KafkaListener", "JmsListener", "RabbitListener",
            "SqsListener", "StreamListener");

    /** 呼び出しの入口になるメソッドの種類と表示。{@code kind} は http / controller / scheduled / listener / main。 */
    public record EntryPoint(String kind, String label) {
    }

    /** グラフに入れたメソッド。{@code line} と {@code column} はメソッド名の位置(1 始まり)。 */
    public record MethodNode(String key, String label, Path file, int line, int column, EntryPoint entryPoint,
                             List<Caller> callers) {
    }

    /** 呼び出し元。{@code inferred} は型が決まらず名前だけで結び付けたもの。 */
    public record Caller(String method, boolean inferred) {
    }

    /** statement の直接の呼び出し元(Mapper のメソッドと、文字列で呼んでいるメソッド)。 */
    public record StatementCallers(String namespace, String id, List<Caller> callers) {
    }

    private final List<StatementCallers> statements;
    private final Map<String, MethodNode> methods;

    private CallGraph(List<StatementCallers> statements, Map<String, MethodNode> methods) {
        this.statements = statements;
        this.methods = methods;
    }

    public static CallGraph empty() {
        return new CallGraph(List.of(), Map.of());
    }

    public List<StatementCallers> statements() {
        return statements;
    }

    public Map<String, MethodNode> methods() {
        return methods;
    }

    public boolean isEmpty() {
        return statements.isEmpty();
    }

    /**
     * @param statementIds namespace → その namespace の statement の id
     */
    public static CallGraph build(JavaSources sources, Map<String, Set<String>> statementIds) {
        if (statementIds.isEmpty()) {
            return empty();
        }
        return new Builder(sources).build(statementIds);
    }

    // ---------------------------------------------------------------------------------------------

    /** ワークスペースの型 1 つ分。 */
    private static final class TypeInfo {
        final String qualifiedName;
        final String label;
        final Path file;
        final CompilationUnit unit;
        final TypeDeclaration<?> declaration;
        final Map<String, String> fieldTypes = new HashMap<>();
        final List<CallableDeclaration<?>> callables = new ArrayList<>();
        final List<String> supertypeNames = new ArrayList<>();
        final List<TypeInfo> supertypes = new ArrayList<>();

        TypeInfo(String qualifiedName, String label, Path file, CompilationUnit unit, TypeDeclaration<?> declaration) {
            this.qualifiedName = qualifiedName;
            this.label = label;
            this.file = file;
            this.unit = unit;
            this.declaration = declaration;
        }
    }

    private static final class Builder {
        private final JavaSources sources;
        private final Map<String, TypeInfo> types = new LinkedHashMap<>();
        // 呼び出し先 → 呼び出し元(型が決まったもの)。
        private final Map<String, Set<String>> directCallers = new HashMap<>();
        // 名前と引数の数 → その呼び出しを含むメソッド(型が決まらなかったもの)。
        private final Map<String, Set<String>> unresolvedCallers = new HashMap<>();
        // 名前と引数の数 → ワークスペースで宣言されているメソッド。
        private final Map<String, List<String>> declaredBySignature = new HashMap<>();
        // "namespace.id" の文字列で statement を呼んでいるメソッド。
        private final Map<String, Set<String>> statementStringCallers = new HashMap<>();
        // メソッドのキー → 宣言。
        private final Map<String, Declared> declared = new HashMap<>();
        // 同じファイルの中の型(入れ子を含む)を、ファイルの中での名前で引く。
        private final Map<CompilationUnit, Map<String, TypeInfo>> typesByUnit = new IdentityHashMap<>();
        // ファイルごとの、型の名前を解決した結果。呼び出しのたびに import をたどり直さないため。
        private final Map<CompilationUnit, Map<String, Optional<TypeInfo>>> resolved = new IdentityHashMap<>();

        private record Declared(TypeInfo type, CallableDeclaration<?> callable, String name, int arity) {
        }

        Builder(JavaSources sources) {
            this.sources = sources;
        }

        CallGraph build(Map<String, Set<String>> statementIds) {
            for (JavaSources.ParsedFile parsed : sources.files()) {
                String pkg = parsed.unit().getPackageDeclaration().map(p -> p.getNameAsString()).orElse("");
                for (TypeDeclaration<?> type : parsed.unit().getTypes()) {
                    indexType(parsed.file(), parsed.unit(), type, pkg.isEmpty() ? "" : pkg + ".", "");
                }
            }
            for (TypeInfo type : types.values()) {
                for (String name : type.supertypeNames) {
                    TypeInfo supertype = resolveType(name, type.unit);
                    if (supertype != null && supertype != type) {
                        type.supertypes.add(supertype);
                    }
                }
            }
            for (TypeInfo type : types.values()) {
                for (CallableDeclaration<?> callable : type.callables) {
                    collectCalls(type, callable);
                }
            }
            return closure(statementIds);
        }

        private void indexType(Path file, CompilationUnit unit, TypeDeclaration<?> type, String prefix, String outerLabel) {
            String qualifiedName = prefix + type.getNameAsString();
            String label = outerLabel.isEmpty() ? type.getNameAsString() : outerLabel + "." + type.getNameAsString();
            TypeInfo info = new TypeInfo(qualifiedName, label, file, unit, type);
            types.putIfAbsent(qualifiedName, info);
            typesByUnit.computeIfAbsent(unit, k -> new HashMap<>()).putIfAbsent(label, info);
            if (type instanceof ClassOrInterfaceDeclaration classOrInterface) {
                classOrInterface.getExtendedTypes().forEach(t -> info.supertypeNames.add(rawName(t)));
                classOrInterface.getImplementedTypes().forEach(t -> info.supertypeNames.add(rawName(t)));
            } else if (type instanceof EnumDeclaration enumDeclaration) {
                enumDeclaration.getImplementedTypes().forEach(t -> info.supertypeNames.add(rawName(t)));
            } else if (type instanceof RecordDeclaration record) {
                record.getImplementedTypes().forEach(t -> info.supertypeNames.add(rawName(t)));
            }
            for (BodyDeclaration<?> member : type.getMembers()) {
                if (member instanceof FieldDeclaration field) {
                    for (VariableDeclarator variable : field.getVariables()) {
                        info.fieldTypes.put(variable.getNameAsString(), rawName(variable.getType()));
                    }
                } else if (member instanceof MethodDeclaration method) {
                    info.callables.add(method);
                    register(info, method, method.getNameAsString(), method.getParameters().size());
                } else if (member instanceof ConstructorDeclaration constructor) {
                    info.callables.add(constructor);
                    register(info, constructor, "<init>", constructor.getParameters().size());
                } else if (member instanceof TypeDeclaration<?> nested) {
                    indexType(file, unit, nested, qualifiedName + ".", label);
                }
            }
        }

        private void register(TypeInfo type, CallableDeclaration<?> callable, String name, int arity) {
            String key = key(type, name, arity);
            declared.putIfAbsent(key, new Declared(type, callable, name, arity));
            if (!name.equals("<init>")) {
                declaredBySignature.computeIfAbsent(signature(name, arity), k -> new ArrayList<>()).add(key);
            }
        }

        private void collectCalls(TypeInfo type, CallableDeclaration<?> callable) {
            String callerKey = key(type, callableName(callable), callable.getParameters().size());
            Map<String, String> locals = localTypes(callable);
            for (MethodCallExpr call : callable.findAll(MethodCallExpr.class)) {
                String name = call.getNameAsString();
                int arity = call.getArguments().size();
                recordStatementString(callerKey, call);
                List<TypeInfo> targets = targetTypes(type, locals, call);
                if (targets == null) {
                    unresolvedCallers.computeIfAbsent(signature(name, arity), k -> new LinkedHashSet<>()).add(callerKey);
                    continue;
                }
                for (TypeInfo target : targets) {
                    String calleeKey = findMethod(target, name, arity, new LinkedHashSet<>());
                    if (calleeKey != null) {
                        directCallers.computeIfAbsent(calleeKey, k -> new LinkedHashSet<>()).add(callerKey);
                        break;
                    }
                }
            }
        }

        /** {@code sqlSession.selectList("namespace.id", ...)} の文字列。 */
        private void recordStatementString(String callerKey, MethodCallExpr call) {
            if (!SQL_SESSION_METHODS.contains(call.getNameAsString()) || call.getArguments().isEmpty()) {
                return;
            }
            Expression first = call.getArgument(0);
            if (first instanceof StringLiteralExpr literal && literal.getValue().contains(".")) {
                statementStringCallers.computeIfAbsent(literal.getValue(), k -> new LinkedHashSet<>()).add(callerKey);
            }
        }

        /**
         * 呼び出し先の型の候補(見つかったメソッドを持つ最初の型を使う)。型が決まらなければ null。
         * ワークスペースの外の型(List など)が決まったときは空のリスト(呼び出し元として数えない)。
         */
        private List<TypeInfo> targetTypes(TypeInfo type, Map<String, String> locals, MethodCallExpr call) {
            Optional<Expression> scope = call.getScope();
            if (scope.isEmpty() || scope.get() instanceof ThisExpr) {
                return List.of(type);
            }
            Expression expression = scope.get();
            if (expression instanceof SuperExpr) {
                return type.supertypes;
            }
            if (expression instanceof FieldAccessExpr fieldAccess && fieldAccess.getScope() instanceof ThisExpr) {
                return typeOfName(type, fieldTypeInChain(type, fieldAccess.getNameAsString(), new LinkedHashSet<>()));
            }
            if (expression instanceof NameExpr nameExpr) {
                String name = nameExpr.getNameAsString();
                String declaredType = locals.get(name);
                if (declaredType == null) {
                    declaredType = fieldTypeInChain(type, name, new LinkedHashSet<>());
                }
                if (declaredType != null) {
                    return typeOfName(type, declaredType);
                }
                // 変数でなければクラス名(static メソッドの呼び出し)かもしれない。
                TypeInfo staticTarget = resolveType(name, type.unit);
                if (staticTarget != null) {
                    return List.of(staticTarget);
                }
                return Character.isUpperCase(name.charAt(0)) ? List.of() : null;
            }
            return null;
        }

        private List<TypeInfo> typeOfName(TypeInfo context, String typeName) {
            if (typeName == null || typeName.equals("var")) {
                return null;
            }
            TypeInfo resolved = resolveType(typeName, context.unit);
            return resolved == null ? List.of() : List.of(resolved);
        }

        /**
         * メソッドの引数、ラムダの引数、ローカル変数の名前 → 型。同じ名前が複数あれば最初のもの。
         * 型を書かないラムダの引数は {@code var} と同じく「分からない」にする。
         */
        private static Map<String, String> localTypes(CallableDeclaration<?> callable) {
            Map<String, String> locals = new HashMap<>();
            for (Parameter parameter : callable.findAll(Parameter.class)) {
                locals.putIfAbsent(parameter.getNameAsString(),
                        parameter.getType().isUnknownType() ? "var" : rawName(parameter.getType()));
            }
            for (VariableDeclarator variable : callable.findAll(VariableDeclarator.class)) {
                locals.putIfAbsent(variable.getNameAsString(), rawName(variable.getType()));
            }
            return locals;
        }

        private String fieldTypeInChain(TypeInfo type, String name, Set<TypeInfo> visited) {
            if (!visited.add(type)) {
                return null;
            }
            String fieldType = type.fieldTypes.get(name);
            if (fieldType != null) {
                return fieldType;
            }
            for (TypeInfo supertype : type.supertypes) {
                String inherited = fieldTypeInChain(supertype, name, visited);
                if (inherited != null) {
                    return inherited;
                }
            }
            return null;
        }

        /** 型とその親の型から、名前と引数の数が合うメソッドを探す。引数の数が合わなければ、同じ名前が 1 つだけのものを使う。 */
        private String findMethod(TypeInfo type, String name, int arity, Set<TypeInfo> visited) {
            if (!visited.add(type)) {
                return null;
            }
            String exact = key(type, name, arity);
            if (declared.containsKey(exact)) {
                return exact;
            }
            String onlyByName = null;
            int count = 0;
            for (CallableDeclaration<?> callable : type.callables) {
                if (callable instanceof MethodDeclaration && callable.getNameAsString().equals(name)) {
                    count++;
                    onlyByName = key(type, name, callable.getParameters().size());
                }
            }
            // 可変長引数のメソッドなど、引数の数が宣言と違う呼び出し。
            if (count == 1 && type.callables.stream().anyMatch(c -> c instanceof MethodDeclaration m
                    && m.getNameAsString().equals(name) && m.getParameters().stream().anyMatch(Parameter::isVarArgs))) {
                return onlyByName;
            }
            for (TypeInfo supertype : type.supertypes) {
                String inherited = findMethod(supertype, name, arity, visited);
                if (inherited != null) {
                    return inherited;
                }
            }
            return null;
        }

        /** 単純名(または完全修飾名)を、ワークスペースの型にする。外部の型や分からないものは null。 */
        private TypeInfo resolveType(String name, CompilationUnit unit) {
            if (name == null || name.isEmpty()) {
                return null;
            }
            Map<String, Optional<TypeInfo>> cache = resolved.computeIfAbsent(unit, k -> new HashMap<>());
            Optional<TypeInfo> cached = cache.get(name);
            if (cached == null) {
                cached = Optional.ofNullable(resolveTypeUncached(name, unit));
                cache.put(name, cached);
            }
            return cached.orElse(null);
        }

        private TypeInfo resolveTypeUncached(String name, CompilationUnit unit) {
            if (types.containsKey(name)) {
                return types.get(name);
            }
            String first = name.contains(".") ? name.substring(0, name.indexOf('.')) : name;
            String rest = name.contains(".") ? name.substring(name.indexOf('.')) : "";
            for (ImportDeclaration imported : unit.getImports()) {
                if (imported.isStatic()) {
                    continue;
                }
                String importedName = imported.getNameAsString();
                if (!imported.isAsterisk() && (importedName.endsWith("." + first) || importedName.equals(first))) {
                    return types.get(importedName + rest);
                }
            }
            String pkg = unit.getPackageDeclaration().map(p -> p.getNameAsString() + ".").orElse("");
            TypeInfo samePackage = types.get(pkg + name);
            if (samePackage != null) {
                return samePackage;
            }
            // 同じファイルの中のクラス(入れ子を含む)。
            TypeInfo sameFile = typesByUnit.getOrDefault(unit, Map.of()).get(name);
            if (sameFile != null) {
                return sameFile;
            }
            TypeInfo found = null;
            for (ImportDeclaration imported : unit.getImports()) {
                if (imported.isAsterisk() && !imported.isStatic()) {
                    TypeInfo candidate = types.get(imported.getNameAsString() + "." + name);
                    if (candidate != null) {
                        if (found != null) {
                            return null;
                        }
                        found = candidate;
                    }
                }
            }
            return found;
        }

        /** mapper のメソッドから呼び出し元をさかのぼり、たどれたメソッドだけでグラフを作る。 */
        private CallGraph closure(Map<String, Set<String>> statementIds) {
            List<StatementCallers> statements = new ArrayList<>();
            Deque<String> queue = new ArrayDeque<>();
            Set<String> reached = new LinkedHashSet<>();
            for (Map.Entry<String, Set<String>> entry : statementIds.entrySet()) {
                String namespace = entry.getKey();
                TypeInfo mapper = types.get(namespace);
                for (String id : entry.getValue()) {
                    List<Caller> callers = new ArrayList<>();
                    if (mapper != null) {
                        for (CallableDeclaration<?> callable : mapper.callables) {
                            if (callable instanceof MethodDeclaration && callable.getNameAsString().equals(id)) {
                                String methodKey = key(mapper, id, callable.getParameters().size());
                                callers.add(new Caller(methodKey, false));
                                enqueue(methodKey, queue, reached);
                            }
                        }
                    }
                    for (String caller : statementStringCallers.getOrDefault(namespace + "." + id, Set.of())) {
                        callers.add(new Caller(caller, false));
                        enqueue(caller, queue, reached);
                    }
                    if (!callers.isEmpty()) {
                        statements.add(new StatementCallers(namespace, id, callers));
                    }
                }
            }
            Map<String, List<Caller>> callersByMethod = new LinkedHashMap<>();
            while (!queue.isEmpty()) {
                String method = queue.removeFirst();
                List<Caller> callers = callersOf(method);
                callersByMethod.put(method, callers);
                for (Caller caller : callers) {
                    if (reached.size() >= MAX_METHODS) {
                        break;
                    }
                    enqueue(caller.method(), queue, reached);
                }
            }
            Map<String, MethodNode> methods = new LinkedHashMap<>();
            for (String method : reached) {
                Declared declaration = declared.get(method);
                if (declaration == null) {
                    continue;
                }
                CallableDeclaration<?> callable = declaration.callable();
                int line = callable.getName().getBegin().map(p -> p.line).orElse(1);
                int column = callable.getName().getBegin().map(p -> p.column).orElse(1);
                String label = declaration.type().label + "." + (declaration.name().equals("<init>")
                        ? declaration.type().declaration.getNameAsString()
                        : declaration.name());
                List<Caller> callers = callersByMethod.getOrDefault(method, List.of()).stream()
                        .filter(c -> declared.containsKey(c.method()))
                        .toList();
                methods.put(method, new MethodNode(method, label, declaration.type().file, line, column,
                        entryPoint(declaration), callers));
            }
            return new CallGraph(statements, methods);
        }

        private static void enqueue(String method, Deque<String> queue, Set<String> reached) {
            if (reached.add(method)) {
                queue.addLast(method);
            }
        }

        /** 直接の呼び出し元に、インターフェースや親クラスの同じメソッドの呼び出し元と、推定の呼び出し元を足す。 */
        private List<Caller> callersOf(String method) {
            Declared declaration = declared.get(method);
            Map<String, Caller> callers = new LinkedHashMap<>();
            for (String caller : directCallers.getOrDefault(method, Set.of())) {
                callers.putIfAbsent(caller, new Caller(caller, false));
            }
            if (declaration == null) {
                return new ArrayList<>(callers.values());
            }
            for (String overridden : overriddenMethods(declaration.type(), declaration.name(), declaration.arity(),
                    new LinkedHashSet<>())) {
                for (String caller : directCallers.getOrDefault(overridden, Set.of())) {
                    callers.putIfAbsent(caller, new Caller(caller, false));
                }
            }
            List<String> sameSignature = declaredBySignature.getOrDefault(
                    signature(declaration.name(), declaration.arity()), List.of());
            if (sameSignature.size() == 1) {
                for (String caller : unresolvedCallers.getOrDefault(
                        signature(declaration.name(), declaration.arity()), Set.of())) {
                    if (!caller.equals(method)) {
                        callers.putIfAbsent(caller, new Caller(caller, true));
                    }
                }
            }
            return new ArrayList<>(callers.values());
        }

        private List<String> overriddenMethods(TypeInfo type, String name, int arity, Set<TypeInfo> visited) {
            List<String> result = new ArrayList<>();
            if (!visited.add(type)) {
                return result;
            }
            for (TypeInfo supertype : type.supertypes) {
                String key = key(supertype, name, arity);
                if (declared.containsKey(key)) {
                    result.add(key);
                }
                result.addAll(overriddenMethods(supertype, name, arity, visited));
            }
            return result;
        }

        // --- 入口の判定 ---------------------------------------------------------------------------

        private static EntryPoint entryPoint(Declared declaration) {
            CallableDeclaration<?> callable = declaration.callable();
            TypeDeclaration<?> type = declaration.type().declaration;
            for (AnnotationExpr annotation : callable.getAnnotations()) {
                String name = annotation.getName().getIdentifier();
                if (HTTP_ANNOTATIONS.containsKey(name)) {
                    return new EntryPoint("http", HTTP_ANNOTATIONS.get(name) + " "
                            + joinPaths(classPath(type), firstPath(annotation)));
                }
                if (name.equals("RequestMapping")) {
                    String verb = requestMethod(annotation);
                    return new EntryPoint("http", verb + " " + joinPaths(classPath(type), firstPath(annotation)));
                }
                if (JAX_RS_METHODS.contains(name)) {
                    String path = callable.getAnnotationByName("Path").map(CallGraph.Builder::firstPath).orElse("");
                    String classPath = type.getAnnotationByName("Path").map(CallGraph.Builder::firstPath).orElse("");
                    return new EntryPoint("http", name + " " + joinPaths(classPath, path));
                }
                if (name.equals("Scheduled")) {
                    return new EntryPoint("scheduled", "@Scheduled");
                }
                if (LISTENER_ANNOTATIONS.contains(name)) {
                    return new EntryPoint("listener", "@" + name);
                }
            }
            if (callable instanceof MethodDeclaration method && method.isStatic()
                    && method.getNameAsString().equals("main") && method.getParameters().size() == 1) {
                return new EntryPoint("main", "main");
            }
            if (isControllerMethod(callable, type)) {
                return new EntryPoint("controller", declaration.type().label + "." + callable.getNameAsString());
            }
            return null;
        }

        /**
         * URL の注釈がなくても、Controller のメソッドなら呼び出しの入口とみなす。
         * Struts の Action や社内フレームワークのように、注釈を使わずに画面や API を受けるプロジェクトでは、
         * Controller まで辿れても入口が見つからなかったため。{@code @Controller} / {@code @RestController} の
         * クラスか、名前が Controller / Action で終わるクラスの、static でない public メソッドを対象にする
         * ({@code @Controller} のクラスは private 以外)。URL は分からないので、表示はクラス名とメソッド名にする。
         */
        private static boolean isControllerMethod(CallableDeclaration<?> callable, TypeDeclaration<?> type) {
            if (!(callable instanceof MethodDeclaration method) || method.isStatic()
                    || (type instanceof ClassOrInterfaceDeclaration classOrInterface && classOrInterface.isInterface())) {
                return false;
            }
            boolean annotated = type.getAnnotations().stream()
                    .map(annotation -> annotation.getName().getIdentifier())
                    .anyMatch(name -> name.equals("Controller") || name.equals("RestController"));
            if (annotated) {
                return !method.isPrivate();
            }
            String name = type.getNameAsString();
            return (name.endsWith("Controller") || name.endsWith("Action")) && method.isPublic();
        }

        private static String classPath(TypeDeclaration<?> type) {
            return type.getAnnotationByName("RequestMapping").map(CallGraph.Builder::firstPath).orElse("");
        }

        /** 注釈の value / path(なければ単一の値)の最初の文字列。 */
        private static String firstPath(AnnotationExpr annotation) {
            Expression value = null;
            if (annotation instanceof SingleMemberAnnotationExpr single) {
                value = single.getMemberValue();
            } else if (annotation instanceof NormalAnnotationExpr normal) {
                for (MemberValuePair pair : normal.getPairs()) {
                    if (pair.getNameAsString().equals("value") || pair.getNameAsString().equals("path")) {
                        value = pair.getValue();
                        break;
                    }
                }
            }
            if (value instanceof ArrayInitializerExpr array) {
                NodeList<Expression> values = array.getValues();
                value = values.isEmpty() ? null : values.get(0);
            }
            return value instanceof StringLiteralExpr literal ? literal.getValue() : "";
        }

        /** {@code @RequestMapping(method = RequestMethod.GET)} の GET。指定がなければ、すべての HTTP メソッドを表す ANY。 */
        private static String requestMethod(AnnotationExpr annotation) {
            if (annotation instanceof NormalAnnotationExpr normal) {
                for (MemberValuePair pair : normal.getPairs()) {
                    if (pair.getNameAsString().equals("method")) {
                        Expression value = pair.getValue();
                        if (value instanceof ArrayInitializerExpr array && !array.getValues().isEmpty()) {
                            value = array.getValues().get(0);
                        }
                        String text = value.toString();
                        return text.substring(text.lastIndexOf('.') + 1).toUpperCase(Locale.ROOT);
                    }
                }
            }
            return "ANY";
        }

        private static String joinPaths(String prefix, String path) {
            String joined = (trimSlashes(prefix) + "/" + trimSlashes(path)).replaceAll("/+", "/");
            joined = "/" + trimSlashes(joined);
            return joined;
        }

        private static String trimSlashes(String value) {
            String result = value.trim();
            while (result.startsWith("/")) {
                result = result.substring(1);
            }
            while (result.endsWith("/")) {
                result = result.substring(0, result.length() - 1);
            }
            return result;
        }

        // --- 小さな道具 --------------------------------------------------------------------------

        private static String key(TypeInfo type, String name, int arity) {
            return type.qualifiedName + "#" + name + "/" + arity;
        }

        private static String signature(String name, int arity) {
            return name + "/" + arity;
        }

        private static String callableName(CallableDeclaration<?> callable) {
            return callable instanceof ConstructorDeclaration ? "<init>" : callable.getNameAsString();
        }

        /** {@code List<User>} → {@code List}、{@code com.example.Foo} → そのまま。 */
        private static String rawName(Type type) {
            if (type instanceof ClassOrInterfaceType classType) {
                return classType.getScope().map(s -> rawName(s) + ".").orElse("") + classType.getNameAsString();
            }
            return type.asString();
        }
    }

    /** テストやログのための、statement からたどれる入口の一覧(重複なし、見つけた順)。 */
    public List<EntryPoint> entryPointsOf(String namespace, String id) {
        Set<EntryPoint> found = new LinkedHashSet<>();
        Set<String> visited = new LinkedHashSet<>();
        Deque<String> queue = new ArrayDeque<>();
        for (StatementCallers statement : statements) {
            if (statement.namespace().equals(namespace) && statement.id().equals(id)) {
                statement.callers().forEach(c -> queue.add(c.method()));
            }
        }
        while (!queue.isEmpty()) {
            String method = queue.removeFirst();
            if (!visited.add(method)) {
                continue;
            }
            MethodNode node = methods.get(method);
            if (node == null) {
                continue;
            }
            if (node.entryPoint() != null) {
                found.add(node.entryPoint());
            }
            node.callers().forEach(c -> queue.add(c.method()));
        }
        return Collections.unmodifiableList(new ArrayList<>(found));
    }
}
