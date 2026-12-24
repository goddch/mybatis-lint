import type { JavaClasses } from './javaClasses';
import { chooseCallable, overridingMethod, simpleName } from './javaOverloads';
import {
  PRIMITIVES, effectsOf, mayChangeArguments, mayChangeReceiver, membersOf, readExpression, readStatements,
} from './javaSyntax';
import type {
  CallableDeclaration, Expression, FieldDeclaration, JavaClass, NewExpression, Parameter, Span, Statement,
} from './javaSyntax';
import { NULL, binary, callOnLibrary, callOnValue, convert, join, literal, text, unary, written } from './javaValues';
import type { JavaObject, Problem, SimpleValue, TextValue, Unknown, Value } from './javaValues';

/**
 * Works out the value of a Java constant by following what Java does to make it: field
 * initializers, constructors, getters and other methods, as far as their source is there. Nothing
 * is compiled or run. A value is only given when it is certain: code that cannot be followed makes
 * the values it may change unknown, together with the reason, and everything else goes on.
 */

/** The text that MyBatis writes for `${...}`, or why it is not known. */
export type ConstantValue = { text: string } | { problem: Problem };

/** The value of the constant `name` of `type`. `path` is what follows it, such as `code` or `getCode()`. */
export function evaluateConstant(type: JavaClass, name: string, path: string[], classes: JavaClasses): ConstantValue {
  try {
    const value = new Evaluation(classes).reference(type, name, path);
    return value.kind === 'unknown' ? { problem: value.problem } : { text: value.text };
  } catch (error) {
    if (!(error instanceof Stopped)) {
      throw error;
    }
    return { problem: error.unknown.problem };
  }
}

/** Far more than real constants need; for code that would never end. */
const MAX_DEPTH = 50;
const MAX_STEPS = 10_000;

const ONE: SimpleValue = { kind: 'integer', value: 1n, isLong: false };

interface Local {
  type: string;
  value: Value;
}

/** A method, constructor or initializer that is being run. */
interface Frame {
  /** The class that the code is in. */
  type: JavaClass;
  /** Undefined in static code. */
  self?: JavaObject;
  locals: Map<string, Local>;
  /** Set when code that is not followed may have returned already. */
  uncertain?: Unknown;
}

/** What a name stands for. */
type Place =
  | { kind: 'local'; local: Local }
  | { kind: 'field'; object: JavaObject; field: FieldDeclaration | string }
  | { kind: 'constant'; field: FieldDeclaration }
  | Unknown;

/** Nothing more can be said: Java throws an exception here, or there is too much to follow. */
class Stopped extends Error {
  constructor(readonly unknown: Unknown) {
    super();
  }
}

class Evaluation {
  /** The values of `static final` fields, as far as they are worked out. */
  private readonly constants = new Map<FieldDeclaration, Value>();
  /** Those being worked out, the innermost last. */
  private readonly running: FieldDeclaration[] = [];
  /** Static code after a constant that has been run, because it may change the constant. */
  private readonly ranLater = new Set<Span>();
  /** Set while such code runs: what it stores may be there before or after the constant is used. */
  private late?: Unknown;
  /** Names of constants whose objects may have been changed by code that is not followed. */
  private readonly touched = new Map<string, Problem>();
  private depth = 0;
  private steps = 0;

  constructor(private readonly classes: JavaClasses) { }

  // --- Constants -----------------------------------------------------------

  reference(type: JavaClass, name: string, path: string[]): TextValue | Unknown {
    const field = this.fieldOf(type, name, true);
    let value: Value = field ? this.constant(field) : this.missing(type, name);
    let label = `${type.name}.${name}`;
    for (const step of path) {
      if (value.kind === 'null') {
        break;
      }
      const owner: string = value.kind === 'object' ? value.type.name : label;
      value = this.property(value, step, owner);
      label = `${owner}.${step}`;
    }
    return value.kind === 'null' ? unknown({ kind: 'noValue', name: label }) : this.textOf(value);
  }

  private constant(field: FieldDeclaration): Value {
    const known = this.constants.get(field);
    if (known) {
      return known;
    }
    const name = `${field.owner.name}.${field.name}`;
    if (!field.isStatic || !field.isFinal) {
      return unknown({ kind: 'notConstant', name });
    }
    // Static fields get their values in the order of the source, so this one may still be null, or 0.
    const isTooEarly = this.running.some(({ owner, span }) => owner === field.owner && span[0] <= field.span[0]);
    if (isTooEarly && !this.isInlined(field)) {
      return unknown({ kind: 'noValue', name });
    }
    const { late } = this;
    this.late = undefined;
    this.running.push(field);
    let value: Value;
    try {
      value = this.nested(field.owner, field.span, () => this.initialValue(field));
    } finally {
      this.running.pop();
      this.late = late;
    }
    this.constants.set(field, value);
    const problem = this.touched.get(field.name);
    if (problem) {
      this.lose([value], problem);
    }
    this.runLaterCode(field, value);
    return value;
  }

  private initialValue(field: FieldDeclaration): Value {
    const { owner, enumConstant } = field;
    const site = unsupported(owner, field.span);
    const frame: Frame = { type: owner, locals: new Map() };
    if (enumConstant) {
      return enumConstant.anonymous ? site : this.object(owner, enumConstant.args.map((arg) => this.value(arg, frame)), site, field);
    }
    return (field.value && convert(this.value(readExpression(owner.file, field.value), frame), field.type)) ?? site;
  }

  /** The object of a constant can still be changed by the static code after it. */
  private runLaterCode(field: FieldDeclaration, value: Value): void {
    if (value.kind !== 'object') {
      return;
    }
    const { owner } = field;
    const { fields, staticBlocks } = membersOf(owner);
    const initializers = fields.flatMap(({ isStatic, value: span }) => (isStatic && span ? [span] : []));
    for (const span of [...staticBlocks, ...initializers]) {
      if (span[0] < field.span[0] || span === field.value || this.ranLater.has(span) || !this.mayChange(field.name, owner, span)) {
        continue;
      }
      this.ranLater.add(span);
      const { late } = this;
      const frame: Frame = { type: owner, locals: new Map() };
      this.late = unsupported(owner, span);
      try {
        if (staticBlocks.includes(span)) {
          this.run(readStatements(owner.file, span), frame);
        } else {
          this.value(readExpression(owner.file, span), frame);
        }
      } catch (error) {
        if (!(error instanceof Stopped)) {
          throw error;
        }
        this.lose([value], error.unknown.problem);
      } finally {
        this.late = late;
      }
    }
  }

  /** Whether the code, or a method of the class that it calls, may change the object of the constant `name`. */
  private mayChange(name: string, type: JavaClass, span: Span, seen = new Set<Span>()): boolean {
    seen.add(span);
    const { changed, ownCalls } = effectsOf(type.file, span);
    return changed.has(name) || [...ownCalls].some((called) => this.methodsOf(type, called)
      .some(({ owner, body }) => body && !seen.has(body) && this.mayChange(name, owner, body, seen)));
  }

  /** Whether the compiler copies the value to where it is used, so that the order of the fields does not matter. */
  private isInlined(field: FieldDeclaration, depth = 0): boolean {
    const { owner, value } = field;
    if (!field.isStatic || !field.isFinal || !value || !isConstantType(field.type) || depth > MAX_DEPTH) {
      return false;
    }
    const frame: Frame = { type: owner, locals: new Map() };
    const isConstant = (expression: Expression): boolean => {
      this.count(unsupported(owner, expression.span));
      switch (expression.kind) {
        case 'literal': return expression.text !== 'null';
        case 'unary': return isConstant(expression.operand);
        case 'cast': return isConstantType(expression.type) && isConstant(expression.operand);
        case 'binary': return isConstant(expression.left) && isConstant(expression.right);
        case 'conditional': return isConstant(expression.test) && isConstant(expression.then) && isConstant(expression.otherwise);
        case 'name': case 'member': {
          const target = this.staticField(expression, frame);
          return target !== undefined && this.isInlined(target, depth + 1);
        }
        default: return false;
      }
    };
    return isConstant(readExpression(owner.file, value));
  }

  private staticField(expression: Extract<Expression, { kind: 'name' | 'member' }>, frame: Frame): FieldDeclaration | undefined {
    if (expression.kind === 'name') {
      const place = this.variable(expression.name, frame);
      return place?.kind === 'constant' ? place.field : undefined;
    }
    const type = this.classNamed(expression.target, frame);
    return typeof type === 'object' ? this.fieldOf(type, expression.name) : undefined;
  }

  // --- Objects -------------------------------------------------------------

  /** Makes an object as `new` does. `constant` is given for one of an enum. */
  private object(type: JavaClass, args: Value[], site: Unknown, constant?: FieldDeclaration): Value {
    if (type.kind !== (constant ? 'enum' : 'class')) {
      return site;
    }
    const self: JavaObject = { kind: 'object', type, ...(constant ? { constant } : {}), fields: new Map() };
    for (const field of this.classes.lineage(type).classes.flatMap((owner) => membersOf(owner).fields)) {
      if (!field.isStatic) {
        // Java starts with null or 0. But a 0 is rarely meant, and a final constant is there from the start.
        const isNull = !PRIMITIVES.has(field.type) && !(field.isFinal && field.value);
        self.fields.set(field, isNull ? NULL : unknown({ kind: 'noValue', name: `${field.owner.name}.${field.name}` }));
      }
    }
    this.construct(type, args, self, site);
    return self;
  }

  /** Runs the constructor of `type` that fits, and those of its superclasses, on `self`. */
  private construct(type: JavaClass, args: Value[], self: JavaObject, site: Unknown): void {
    const { constructors, initializers } = membersOf(type);
    const { classes: owners, missing } = this.classes.lineage(type);
    const [constructor, another] = chooseCallable(constructors, args, this.classes);
    const isDefault = constructors.length === 0 && args.length === 0;
    if (another || !(constructor ? constructor.parameters : isDefault)) {
      const result = reason(args, site);
      for (const field of self.fields.keys()) {
        if (typeof field === 'string' || owners.includes(field.owner)) {
          self.fields.set(field, result);
        }
      }
      return;
    }
    this.nested(type, constructor?.body ?? type.body, () => {
      const frame: Frame = { type, self, locals: bind(constructor?.parameters ?? [], args, site) };
      const statements = constructor?.body ? readStatements(type.file, constructor.body) : [];
      const first = statements[0]?.kind === 'construct' ? statements[0] : undefined;
      const passed = first ? first.args.map((arg) => this.value(arg, frame)) : [];
      const firstSite = first ? unsupported(type, first.span) : site;
      if (first?.target === 'this') {
        this.construct(type, passed, self, firstSite);
      } else {
        const parent = this.classes.superclassOf(type);
        if (parent) {
          this.construct(parent, passed, self, firstSite);
        } else if (missing !== undefined) {
          // Its constructor may call methods of this class.
          this.lose([self], noSource(missing).problem);
        }
        initializers.forEach((initializer) => this.initialize(initializer, type, self));
        constructor?.lombok?.forEach((field, i) => this.write({ kind: 'field', object: self, field }, args[i], site));
      }
      this.run(first ? statements.slice(1) : statements, frame);
    });
  }

  /** Runs an initializer block, or gives a field the value that is written with it. */
  private initialize(initializer: FieldDeclaration | Span, type: JavaClass, self: JavaObject): void {
    const frame: Frame = { type, self, locals: new Map() };
    if (Array.isArray(initializer)) {
      this.run(readStatements(type.file, initializer), frame);
    } else if (initializer.value) {
      const value = this.value(readExpression(type.file, initializer.value), frame);
      this.write({ kind: 'field', object: self, field: initializer }, value, unsupported(type, initializer.span));
    }
  }

  private create({ type, args, anonymous, span }: NewExpression, frame: Frame): Value {
    const site = unsupported(frame.type, span);
    if (anonymous) {
      this.forget(span, frame, site.problem);
      return site;
    }
    const values = args.map((arg) => this.value(arg, frame));
    const found = this.classes.find(type, frame.type);
    if (found) {
      return this.object(found, values, site);
    }
    if (!this.classes.isJdk(type, frame.type)) {
      return noSource(type);
    }
    // `new Integer("1")` has the same value as `Integer.valueOf("1")`.
    const copy = values.length === 1 ? callOnLibrary(simpleName(type), 'valueOf', values, (value) => this.textOf(value)) : undefined;
    return copy ?? reason(values, site);
  }

  /** What OGNL gives for `.step`. It finds more than Java does, private members among them. */
  private property(value: Value, step: string, owner: string): Value {
    const called = step.endsWith('()') ? step.slice(0, -2) : undefined;
    const notFound = unknown({ kind: 'notFound', name: step, owner });
    if (value.kind === 'unknown') {
      return value;
    }
    if (value.kind !== 'object') {
      return (called === undefined ? undefined : callOnValue(value, called, [])) ?? notFound;
    }
    const { type } = value;
    const methods = this.methodsOf(type, called).filter(({ parameters }) => !parameters || parameters.length === 0);
    // java.lang.Enum has public `name()` and `ordinal()`.
    const isOfEnum = value.constant !== undefined && /^(name|ordinal)$/.test(step);
    const method = called !== undefined ? methods.find(({ isStatic }) => !isStatic) ?? methods[0]
      : getter(methods, step) ?? (isOfEnum ? undefined : accessor(methods, step));
    if (method) {
      return this.callAmong([method], type, value, method.name, [], notFound);
    }
    if (called !== undefined || isOfEnum) {
      return this.callMissing(type, value, called ?? step, [], notFound);
    }
    const field = this.fieldOf(type, step, true);
    if (field) {
      return field.isStatic ? notFound : value.fields.get(field) ?? notFound;
    }
    return value.fields.get(step) ?? this.missing(type, step);
  }

  /** As `String.valueOf` writes it. */
  private textOf(value: Value): TextValue | Unknown {
    if (value.kind === 'unknown') {
      return value;
    }
    if (value.kind !== 'object') {
      return text(written(value));
    }
    const method = this.methodsOf(value.type, 'toString')
      .find(({ parameters, body }) => !parameters || (body && parameters.length === 0));
    if (!method) {
      return this.ownText(value);
    }
    const { name } = value.type;
    const result = this.invoke(method, value, [], unknown({ kind: 'noToString', name }));
    return result.kind === 'unknown' || result.kind === 'string' ? result : unknown({ kind: 'noValue', name: `${name}.toString()` });
  }

  /** What `toString()` of `Enum` or `Object` returns. */
  private ownText(self: JavaObject): TextValue | Unknown {
    if (self.constant) {
      return text(self.constant.name);
    }
    const { missing } = this.classes.lineage(self.type);
    return missing === undefined ? unknown({ kind: 'noToString', name: self.type.name }) : noSource(missing);
  }

  // --- Calls ---------------------------------------------------------------

  /** Those of the class itself first, then those of its superclasses and interfaces, private ones too. */
  private methodsOf(type: JavaClass, name?: string): CallableDeclaration[] {
    return [...this.classes.lineage(type).classes, ...this.classes.interfacesOf(type)]
      .flatMap((owner) => membersOf(owner).methods)
      .filter((method) => name === undefined || method.name === name);
  }

  private call(expression: Extract<Expression, { kind: 'call' }>, frame: Frame): Value {
    const { target, name, span } = expression;
    const site = unsupported(frame.type, span);
    const evaluateArgs = () => expression.args.map((arg) => this.value(arg, frame));
    if (expression.args.some(({ kind }) => kind === 'unreadable')) {
      // A lambda may be given any object that the call uses, as in `List.of(ACTIVE, CLOSED).forEach((each) -> each.init())`.
      this.forget(span, frame, site.problem);
    }
    if (!target || target.kind === 'this') {
      return this.callOwn(name, evaluateArgs(), frame, site);
    }
    if (target.kind === 'super') {
      const parent = this.classes.superclassOf(frame.type);
      const methods = parent ? this.methodsOf(parent, name).filter(({ isPrivate }) => !isPrivate) : [];
      return this.callAmong(methods, parent ?? frame.type, frame.self, name, evaluateArgs(), site, false);
    }
    const isVisible = ({ isPrivate, owner }: CallableDeclaration) => !isPrivate || owner.file === frame.type.file;
    const type = this.classNamed(target, frame);
    if (typeof type === 'string') {
      return this.callOutside(type, name, evaluateArgs(), frame, site);
    }
    if (type) {
      return this.callAmong(this.methodsOf(type, name).filter(isVisible), type, undefined, name, evaluateArgs(), site);
    }
    const receiver = this.value(target, frame);
    const args = evaluateArgs();
    if (receiver.kind === 'unknown') {
      return this.skipCall(name, undefined, args, receiver);
    }
    if (receiver.kind === 'object') {
      return this.callAmong(this.methodsOf(receiver.type, name).filter(isVisible), receiver.type, receiver, name, args, site);
    }
    return callOnValue(receiver, name, args) ?? reason(args, site);
  }

  /** Calls a method without a target: one of the class, of a class around it, or a static import. */
  private callOwn(name: string, args: Value[], frame: Frame, site: Unknown): Value {
    let owner: JavaClass | undefined = frame.type;
    for (; owner; owner = owner.outer) {
      const type = owner;
      const methods = this.methodsOf(type, name).filter((method) => !method.isPrivate || method.owner === type);
      if (methods.length > 0) {
        return this.callAmong(methods, type, type === frame.type ? frame.self : undefined, name, args, site);
      }
      if (this.classes.lineage(type).missing !== undefined) {
        break; // Its superclass without source may have the method.
      }
    }
    const { explicit, onDemand } = staticImports(frame.type, name);
    const outside: string[] = [];
    // Such a superclass comes before an import of everything, and hardly before one of just this name.
    for (const className of explicit !== undefined ? [explicit] : owner ? [] : onDemand) {
      const type = this.classes.named(className);
      const methods = type ? this.methodsOf(type, name).filter(({ isStatic }) => isStatic) : [];
      if (type && methods.length > 0) {
        return this.callAmong(methods, type, undefined, name, args, site);
      }
      if (!type) {
        outside.push(className);
      }
    }
    for (const className of outside) {
      const result = callOnLibrary(simpleName(className), name, args, (value) => this.textOf(value));
      if (result) {
        return result;
      }
    }
    if (outside.length > 0) {
      return this.callOutside(outside.find((className) => !this.classes.isJdk(className, frame.type)) ?? outside[0], name, args, frame, site);
    }
    const type = owner ?? frame.type;
    return this.callMissing(type, type === frame.type ? frame.self : undefined, name, args, site);
  }

  /** Calls the one of `methods` that fits. `self` is undefined for `Type.name(...)`. */
  private callAmong(
    methods: CallableDeclaration[], type: JavaClass, self: JavaObject | undefined, name: string, args: Value[], site: Unknown,
    isVirtual = true,
  ): Value {
    const candidates = chooseCallable(methods, args, this.classes);
    const [chosen, another] = candidates;
    if (!chosen) {
      return this.callMissing(type, self, name, args, site);
    }
    const isOverridable = isVirtual && self !== undefined && !chosen.isStatic && !chosen.isPrivate;
    const method = another ? undefined : isOverridable ? overridingMethod(chosen, self.type, args, this.classes) : chosen;
    if (!method || (!method.isStatic && !self)) {
      return this.skipCall(name, self, args, reason(args, site), self ? this.methodsOf(self.type, name) : candidates);
    }
    // A superclass without source may have a method that is used instead of the one of an interface.
    const missing = method.owner.kind === 'interface' && self ? this.classes.lineage(self.type).missing : undefined;
    return missing === undefined ? this.invoke(method, self, args, site) : this.skipCall(name, self, args, noSource(missing));
  }

  private invoke(method: CallableDeclaration, self: JavaObject | undefined, args: Value[], site: Unknown): Value {
    const { owner, name, type, isStatic, parameters, body, lombok } = method;
    if (lombok && self) {
      const place: Place = { kind: 'field', object: self, field: lombok[0] };
      if (args.length === 0) {
        return this.read(place);
      }
      this.write(place, args[0], site);
      return self; // As with `@Accessors(chain = true)`.
    }
    if (!parameters || !body) {
      const { missing } = this.classes.lineage(self?.type ?? owner);
      const result = name === 'toString' && self ? unknown({ kind: 'noToString', name: self.type.name })
        : missing === undefined ? site : noSource(missing);
      return this.skipCall(name, self, args, result, [method]);
    }
    return this.nested(owner, body, () => {
      const frame: Frame = { type: owner, ...(self && !isStatic ? { self } : {}), locals: bind(parameters, args, site) };
      const result = this.run(readStatements(owner.file, body), frame);
      return type === 'void' ? NULL : frame.uncertain ?? (result && convert(result, type)) ?? unsupported(owner, body);
    });
  }

  /** Calls a static method of a class without source. */
  private callOutside(className: string, name: string, args: Value[], frame: Frame, site: Unknown): Value {
    return callOnLibrary(simpleName(className), name, args, (value) => this.textOf(value))
      ?? (this.classes.isJdk(className, frame.type) ? reason(args, site) : this.skipCall(name, undefined, args, noSource(className)));
  }

  /** Calls a method that no class with source has: one of `Object` or `Enum`, or of a superclass without source. */
  private callMissing(type: JavaClass, self: JavaObject | undefined, name: string, args: Value[], site: Unknown): Value {
    if (self && args.length === 0) {
      if (name === 'toString') {
        return this.ownText(self);
      }
      if (self.constant && name === 'name') {
        return text(self.constant.name);
      }
      if (self.constant && name === 'ordinal') {
        const constants = membersOf(self.constant.owner).fields.filter(({ enumConstant }) => enumConstant);
        return { kind: 'integer', value: BigInt(constants.indexOf(self.constant)), isLong: false };
      }
    }
    const { missing } = this.classes.lineage(type);
    if (missing === undefined) {
      const isInherited = /^(getClass|hashCode|equals|compareTo|getDeclaringClass|values|valueOf)$/.test(name);
      return isInherited ? reason(args, site)
        : this.skipCall(name, self, args, unknown({ kind: 'notFound', name: `${name}()`, owner: type.name }));
    }
    const { problem } = noSource(missing);
    // A getter returns what the setter of the same name stored; the field goes by that name.
    const [, prefix, suffix] = /^(get|is|set)(\p{Lu}.*)$/u.exec(name) ?? [];
    if (self && suffix && args.length === (prefix === 'set' ? 1 : 0)) {
      const field = suffix.charAt(0).toLowerCase() + suffix.slice(1);
      return prefix === 'set' ? this.write({ kind: 'field', object: self, field }, args[0], site)
        : self.fields.get(field) ?? unknown(problem);
    }
    if (self && mayChangeReceiver(name)) {
      // It can only change what is in the superclass.
      for (const field of self.fields.keys()) {
        if (typeof field === 'string') {
          self.fields.set(field, unknown(problem));
        }
      }
    }
    return this.skipCall(name, undefined, args, unknown(problem));
  }

  /** Goes on after a call that is not followed. `methods` are those with source that it may mean. */
  private skipCall(
    name: string, self: JavaObject | undefined, args: Value[], result: Unknown, methods: CallableDeclaration[] = [],
  ): Unknown {
    if (methods.some(({ body }) => body)) {
      methods.forEach((method) => this.forgetMethod(method, self, result.problem));
    } else if (self && mayChangeReceiver(name)) {
      this.lose([self], result.problem);
    }
    if (mayChangeArguments(name)) {
      this.lose(args, result.problem);
    }
    return result;
  }

  // --- Names ---------------------------------------------------------------

  /** The class that a name means, or the name itself when it is of one without source; undefined for anything else. */
  private classNamed(expression: Expression, frame: Frame): JavaClass | string | undefined {
    const name = dottedName(expression);
    if (name === undefined || /^[\p{Ll}_]/u.test(simpleName(name)) || this.variable(name.split('.')[0], frame)) {
      return undefined;
    }
    const type = this.classes.find(name, frame.type);
    if (type) {
      return type;
    }
    // A name in capitals is rather a constant of a superclass without source, unless it is imported.
    const isImported = frame.type.file.imports.some((imported) => !imported.isStatic && !imported.onDemand
      && imported.name.endsWith(`.${name}`));
    if (!isImported && /^[\p{Lu}\p{N}_$]{2,}$/u.test(name)) {
      return undefined;
    }
    return /^(?:\p{Ll}[\p{L}\p{N}_$]*\.)*\p{Lu}[\p{L}\p{N}_$]*$/u.test(name) ? name : undefined;
  }

  /** A field of the class, of its superclasses or its interfaces. */
  private fieldOf(type: JavaClass, name: string, includePrivate = false): FieldDeclaration | undefined {
    const among = (owners: JavaClass[]) => owners.flatMap((owner) => membersOf(owner).fields)
      .find((field) => field.name === name && (includePrivate || field.owner === type || !field.isPrivate));
    return among(this.classes.lineage(type).classes) ?? among(this.classes.interfacesOf(type));
  }

  private missing(type: JavaClass, name: string): Unknown {
    const { missing } = this.classes.lineage(type);
    return missing === undefined ? unknown({ kind: 'notFound', name, owner: type.name }) : noSource(missing);
  }

  private variable(name: string, frame: Frame): Place | undefined {
    const local = frame.locals.get(name);
    if (local) {
      return { kind: 'local', local };
    }
    for (let type: JavaClass | undefined = frame.type; type; type = type.outer) {
      const field = this.fieldOf(type, name);
      if (field) {
        return fieldPlace(field, type === frame.type ? frame.self : undefined);
      }
    }
    const { explicit, onDemand } = staticImports(frame.type, name);
    for (const className of [...(explicit === undefined ? [] : [explicit]), ...onDemand]) {
      const type = this.classes.named(className);
      const field = type && this.fieldOf(type, name);
      if (field?.isStatic) {
        return { kind: 'constant', field };
      }
    }
    return undefined;
  }

  /** Where a variable must be when no class with source has it. */
  private missingVariable(name: string, frame: Frame): Place {
    const { explicit, onDemand } = staticImports(frame.type, name);
    if (explicit !== undefined) {
      const type = this.classes.named(explicit);
      return type ? this.missing(type, name) : noSource(explicit);
    }
    for (let type: JavaClass | undefined = frame.type; type; type = type.outer) {
      if (this.classes.lineage(type).missing !== undefined) {
        return this.missingField(type, name, type === frame.type ? frame.self : undefined);
      }
    }
    const outside = onDemand.find((className) => !this.classes.named(className));
    if (outside !== undefined) {
      return noSource(outside);
    }
    return /^\p{Lu}.*\p{Ll}/u.test(name) ? noSource(name) : unknown({ kind: 'notFound', name, owner: frame.type.name });
  }

  /** A field that can only be in a superclass without source goes by its name. */
  private missingField(type: JavaClass, name: string, object?: JavaObject): Place {
    return object && this.classes.lineage(type).missing !== undefined ? { kind: 'field', object, field: name } : this.missing(type, name);
  }

  private place(expression: Expression, frame: Frame): Place {
    const site = unsupported(frame.type, expression.span);
    if (expression.kind === 'name') {
      return this.variable(expression.name, frame) ?? this.missingVariable(expression.name, frame);
    }
    if (expression.kind !== 'member') {
      return site;
    }
    const { target, name } = expression;
    if (target.kind === 'this' || target.kind === 'super') {
      const own = target.kind === 'this' ? frame.type : this.classes.superclassOf(frame.type);
      const field = own && this.fieldOf(own, name);
      return field ? fieldPlace(field, frame.self) : this.missingField(own ?? frame.type, name, frame.self);
    }
    const type = this.classNamed(target, frame);
    if (typeof type === 'string') {
      return this.classes.isJdk(type, frame.type) ? site : noSource(type);
    }
    if (type) {
      const field = this.fieldOf(type, name);
      return field ? fieldPlace(field, undefined) : this.missing(type, name);
    }
    const object = this.value(target, frame);
    if (object.kind !== 'object') {
      return object.kind === 'unknown' ? object : site;
    }
    const fields = this.classes.lineage(object.type).classes.flatMap((owner) => membersOf(owner).fields)
      .filter((field) => field.name === name);
    if (fields.length > 1) {
      return site; // The type of the variable decides, and that is not known here.
    }
    return fields.length === 1 ? fieldPlace(fields[0], object) : this.missingField(object.type, name, object);
  }

  private read(place: Place): Value {
    switch (place.kind) {
      case 'local': return place.local.value;
      case 'field': return place.object.fields.get(place.field) ?? this.missing(place.object.type, nameOf(place.field));
      case 'constant': return this.constant(place.field);
      default: return place;
    }
  }

  /** Stores a value and returns it, as an assignment does. */
  private write(place: Place, value: Value, site: Unknown): Value {
    if (place.kind === 'local') {
      place.local.value = convert(value, place.local.type) ?? site;
      return place.local.value;
    }
    if (place.kind !== 'field') {
      return value;
    }
    const { object, field } = place;
    // The type of a field without source may change a number, such as 1 to 1.0.
    const stored: Value = typeof field !== 'string' ? convert(value, field.type) ?? site
      : /^(integer|char|decimal)$/.test(value.kind) ? this.missing(object.type, field) : value;
    object.fields.set(field, this.late ?? stored);
    return stored;
  }

  // --- Expressions and statements ------------------------------------------

  private value(expression: Expression, frame: Frame): Value {
    const site = unsupported(frame.type, expression.span);
    this.count(site);
    switch (expression.kind) {
      case 'literal': return literal(expression.text) ?? site;
      case 'this': return frame.self ?? site;
      case 'name': case 'member': return this.read(this.place(expression, frame));
      case 'call': return this.call(expression, frame);
      case 'new': return this.create(expression, frame);
      case 'cast': return convert(this.value(expression.operand, frame), expression.type) ?? site;
      case 'unary': {
        const operand = this.value(expression.operand, frame);
        return unary(expression.operator, operand) ?? reason([operand], site);
      }
      case 'binary': return this.operation(expression, frame, site);
      case 'conditional': {
        const { then, otherwise } = expression;
        const test = this.value(expression.test, frame);
        if (test.kind === 'boolean') {
          const value = this.value(test.value ? then : otherwise, frame);
          return this.isKeptBeside(test.value ? otherwise : then, value, frame) ? value : site;
        }
        const result = reason([test], site);
        this.forget(then.span, frame, result.problem);
        this.forget(otherwise.span, frame, result.problem);
        return result;
      }
      case 'assign': return this.assign(expression, frame, site);
      default:
        this.forget(expression.span, frame, site.problem);
        return site;
    }
  }

  /** Java gives both sides of `?:` one type, so a number can become another one: the 1 of `(true ? 1 : 2.5)` is 1.0. */
  private isKeptBeside(other: Expression, value: Value, frame: Frame): boolean {
    if (value.kind !== 'integer' && value.kind !== 'char') {
      return true;
    }
    const isKeptAs = (type: string | undefined) => type !== undefined && convert(value, type)?.kind === value.kind;
    switch (other.kind) {
      case 'literal': return other.text === 'null' || literal(other.text)?.kind === value.kind;
      case 'unary': return this.isKeptBeside(other.operand, value, frame);
      case 'cast': return isKeptAs(other.type);
      case 'conditional': return this.isKeptBeside(other.then, value, frame) && this.isKeptBeside(other.otherwise, value, frame);
      case 'name': case 'member': return dottedName(other) !== undefined && isKeptAs(declaredType(this.place(other, frame)));
      default: return false;
    }
  }

  private operation({ operator, left, right }: Extract<Expression, { kind: 'binary' }>, frame: Frame, site: Unknown): Value {
    const first = this.value(left, frame);
    if (operator !== '&&' && operator !== '||') {
      return this.operate(operator, first, this.value(right, frame), site);
    }
    if (first.kind !== 'boolean') {
      const result = reason([first], site);
      this.forget(right.span, frame, result.problem);
      return result;
    }
    return first.value === (operator === '||') ? first : this.value(right, frame);
  }

  private operate(operator: string, left: Value, right: Value, site: Unknown): Value {
    if (operator === '+' && (left.kind === 'string' || right.kind === 'string')) {
      const [first, second] = [this.textOf(left), this.textOf(right)];
      return first.kind === 'unknown' ? first : second.kind === 'unknown' ? second : join(first.text, second.text) ?? site;
    }
    return binary(operator, left, right) ?? reason([left, right], site);
  }

  private assign(
    { operator, target, value: source, span }: Extract<Expression, { kind: 'assign' }>, frame: Frame, site: Unknown,
  ): Value {
    const place = this.place(target, frame);
    if (place.kind === 'unknown') {
      const value = source ? this.value(source, frame) : place;
      this.forget(span, frame, place.problem);
      return operator === '=' ? value : place;
    }
    if (operator === '=' && source) {
      return this.write(place, this.value(source, frame), site);
    }
    const before = this.read(place);
    const after = source ? this.operate(operator.slice(0, -1), before, this.value(source, frame), site)
      : this.operate(operator[0], before, ONE, site);
    const stored = this.write(place, after, site);
    // `x++` gives the old value. It starts with the variable, not with the operator.
    return !source && frame.type.file.tokens[span[0]].text !== operator ? before : stored;
  }

  /** Runs statements up to a `return`, whose value it gives. */
  private run(statements: Statement[], frame: Frame): Value | undefined {
    for (const statement of statements) {
      if (frame.uncertain) {
        this.forget(statement.span, frame, frame.uncertain.problem);
        continue;
      }
      const result = this.statement(statement, frame);
      if (result) {
        return result;
      }
    }
    return undefined;
  }

  private statement(statement: Statement, frame: Frame): Value | undefined {
    const site = unsupported(frame.type, statement.span);
    switch (statement.kind) {
      case 'expression':
        this.value(statement.expression, frame);
        return undefined;
      case 'local': {
        const value = (statement.value && convert(this.value(statement.value, frame), statement.type)) ?? site;
        frame.locals.set(statement.name, { type: statement.type, value });
        return undefined;
      }
      case 'return': return statement.value ? this.value(statement.value, frame) : NULL;
      case 'throw': throw new Stopped(site);
      case 'if': return this.branch(statement, frame, site);
      case 'block': {
        const inner: Frame = { ...frame, locals: new Map(frame.locals) };
        const result = this.run(statement.statements, inner);
        frame.uncertain = inner.uncertain;
        return result;
      }
      default:
        this.forget(statement.span, frame, site.problem);
        return undefined;
    }
  }

  private branch({ test, then, otherwise }: Extract<Statement, { kind: 'if' }>, frame: Frame, site: Unknown): Value | undefined {
    const value = this.value(test, frame);
    if (value.kind === 'boolean') {
      const taken = value.value ? then : otherwise;
      return taken && this.statement(taken, frame);
    }
    // With an exception there would be no constant at all, so the other way was taken.
    if (alwaysThrows(then)) {
      return otherwise && this.statement(otherwise, frame);
    }
    if (otherwise && alwaysThrows(otherwise)) {
      return this.statement(then, frame);
    }
    const { problem } = reason([value], site);
    this.forget(then.span, frame, problem);
    if (otherwise) {
      this.forget(otherwise.span, frame, problem);
    }
    return undefined;
  }

  // --- Code that is not followed -------------------------------------------

  /** Goes on after such code: what it may change is not known any more. */
  private forget(span: Span, frame: Frame, problem: Problem, seen = new Set<Span>()): void {
    seen.add(span);
    const { assigned, changed, ownCalls, returns } = effectsOf(frame.type.file, span);
    const { self, locals } = frame;
    const reached: Value[] = self && changed.has('this') ? [self] : [];
    const reach = (value: Value, name: string) => {
      if (changed.has(name)) {
        reached.push(value);
      }
    };
    locals.forEach(({ value }, name) => reach(value, name));
    self?.fields.forEach((value, field) => reach(value, nameOf(field)));
    this.constants.forEach((value, { name }) => reach(value, name));
    this.lose(reached, problem);
    changed.forEach((name) => this.touched.set(name, problem));
    for (const name of assigned) {
      const local = locals.get(name);
      if (local) {
        local.value = unknown(problem);
      }
      for (const field of self?.fields.keys() ?? []) {
        if (nameOf(field) === name) {
          self?.fields.set(field, unknown(problem));
        }
      }
    }
    for (const name of ownCalls) {
      const methods = this.methodsOf(self?.type ?? frame.type, name);
      methods.forEach((method) => this.forgetMethod(method, self, problem, seen));
      if (methods.length === 0 && self && mayChangeReceiver(name)) {
        this.lose([self], problem);
      }
    }
    if (returns) {
      frame.uncertain ??= unknown(problem);
    }
  }

  private forgetMethod({ owner, isStatic, body }: CallableDeclaration, self: JavaObject | undefined, problem: Problem, seen?: Set<Span>): void {
    if (body && !seen?.has(body)) {
      this.forget(body, { type: owner, ...(self && !isStatic ? { self } : {}), locals: new Map() }, problem, seen);
    }
  }

  /** Makes what other code may have changed unknown: fields that are not final, also of the objects in other fields. */
  private lose(values: Value[], problem: Problem): void {
    const seen = new Set<Value>();
    const visit = (value: Value): void => {
      if (value.kind !== 'object' || seen.has(value)) {
        return;
      }
      seen.add(value);
      value.fields.forEach((held, field) => {
        visit(held);
        if (typeof field === 'string' || !field.isFinal) {
          value.fields.set(field, unknown(problem));
        }
      });
    };
    values.forEach(visit);
  }

  private nested<T>(type: JavaClass, span: Span, run: () => T): T {
    if (this.depth >= MAX_DEPTH) {
      throw new Stopped(unsupported(type, span));
    }
    this.depth++;
    try {
      return run();
    } finally {
      this.depth--;
    }
  }

  private count(site: Unknown): void {
    if (++this.steps > MAX_STEPS) {
      throw new Stopped(site);
    }
  }
}

function unknown(problem: Problem): Unknown {
  return { kind: 'unknown', problem };
}

function noSource(className: string): Unknown {
  return unknown({ kind: 'noSource', name: simpleName(className) });
}

function unsupported({ file }: JavaClass, [from]: Span): Unknown {
  return unknown({ kind: 'unsupported', file: file.name, line: file.tokens[Math.min(from, file.tokens.length - 1)].line });
}

/** A result is unknown because one of the values is, or because the code is not supported. */
function reason(values: Value[], site: Unknown): Unknown {
  return values.find((value) => value.kind === 'unknown') ?? site;
}

/** The variables that the parameters are for the code of a method. Arrays are not followed. */
function bind(parameters: Parameter[], args: Value[], site: Unknown): Map<string, Local> {
  return new Map(parameters.map(({ name, type, varargs }, i) => (
    [name, { type, value: varargs ? site : convert(args[i], type) ?? site }]
  )));
}

function fieldPlace(field: FieldDeclaration, object: JavaObject | undefined): Place {
  if (field.isStatic) {
    return { kind: 'constant', field };
  }
  return object ? { kind: 'field', object, field } : unknown({ kind: 'notConstant', name: `${field.owner.name}.${field.name}` });
}

/** Undefined when the source of the declaration is missing. */
function declaredType(place: Place): string | undefined {
  switch (place.kind) {
    case 'local': return place.local.type;
    case 'field': return typeof place.field === 'string' ? undefined : place.field.type;
    case 'constant': return place.field.type;
    default: return undefined;
  }
}

function nameOf(field: FieldDeclaration | string): string {
  return typeof field === 'string' ? field : field.name;
}

function isConstantType(type: string): boolean {
  return PRIMITIVES.has(type) || /^(java\.lang\.)?String$/.test(type);
}

/** `a.b.C` for an expression that is written like that. */
function dottedName(expression: Expression): string | undefined {
  if (expression.kind !== 'member') {
    return expression.kind === 'name' ? expression.name : undefined;
  }
  const target = dottedName(expression.target);
  return target && `${target}.${expression.name}`;
}

/** The classes whose static member `name` is imported: with `import static a.b.C.name;`, or with `import static a.b.C.*;`. */
function staticImports({ file }: JavaClass, name: string): { explicit?: string; onDemand: string[] } {
  const imports = file.imports.filter(({ isStatic }) => isStatic);
  const own = imports.find((imported) => !imported.onDemand && simpleName(imported.name) === name);
  return {
    ...(own ? { explicit: own.name.slice(0, -name.length - 1) } : {}),
    onDemand: imports.filter(({ onDemand }) => onDemand).map((imported) => imported.name),
  };
}

/** The `isX()` or `getX()` that OGNL uses for the property `x`: rather one that is public, as its class must be too. */
function getter(methods: CallableDeclaration[], property: string): CallableDeclaration | undefined {
  const suffix = property.charAt(0).toUpperCase() + property.slice(1);
  const getters = ['is', 'get'].flatMap((prefix) => methods.filter(({ name }) => name === prefix + suffix));
  return getters.find(({ isPublic, owner }) => isPublic && owner.isPublic) ?? getters[0];
}

/** Any other public method that OGNL uses for the property. */
function accessor(methods: CallableDeclaration[], property: string): CallableDeclaration | undefined {
  const candidates = methods.filter(({ name, isPublic }) => isPublic && !name.startsWith('set'));
  const wanted = property.toLowerCase();
  return candidates.find(({ name }) => name === property)
    ?? candidates.find(({ name }) => name.toLowerCase() === wanted)
    ?? candidates.find(({ name }) => ['get', 'has', 'is'].some((prefix) => name.toLowerCase() === prefix + wanted));
}

/** Whether the statement always ends in an exception, such as `{ throw ...; }`. */
function alwaysThrows(statement: Statement): boolean {
  switch (statement.kind) {
    case 'throw': return true;
    case 'if': return statement.otherwise !== undefined && alwaysThrows(statement.then) && alwaysThrows(statement.otherwise);
    case 'block': {
      const decisive = statement.statements.find(({ kind }) => kind !== 'expression' && kind !== 'local');
      return decisive !== undefined && alwaysThrows(decisive);
    }
    default: return false;
  }
}
