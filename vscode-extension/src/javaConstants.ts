/**
 * Reads the value of Java constants that mapper XML refers to as `${@com.example.Const@NAME}`, so
 * the SQL preview can fill them in. A constant can also be an object, as in
 * `static final Status ACTIVE = new Status(CODE, "on")` used as `${@com.example.Const@ACTIVE.code}`.
 * Only the source text is read (nothing is compiled or run), and only values that are certain are
 * returned; for any other constant the reason is, so that the preview can tell why it asks for it.
 */

import { JavaClasses } from './javaClasses';
import { evaluateConstant } from './javaInterpreter';
import type { ConstantValue } from './javaInterpreter';
import { simpleName } from './javaOverloads';
import { readJavaFile } from './javaSyntax';
import type { JavaFile } from './javaSyntax';

export type { ConstantValue } from './javaInterpreter';

/** The texts of the files that may have the class `simpleName` of the package. */
export type JavaSourceLookup = (simpleName: string, packageName: string) => Promise<string[]>;

interface ConstantReference {
  className: string;
  name: string;
  /** What is read from the constant: names of properties, and of methods as in `getCode()`. */
  path: string[];
}

const NAME = '[\\p{L}_$][\\p{L}\\p{N}_$]*';
const REFERENCE = new RegExp(`^@(${NAME}(?:\\.${NAME})*)@(${NAME})((?:\\.${NAME}(?:\\(\\))?)*)$`, 'u');

// Each pass loads the classes that the one before it did not have; real constants need only a few.
const MAX_PASSES = 30;
// When modules have different files for a class, the value has to be the same with each of them.
const MAX_COMBINATIONS = 64;

/** The parts of an OGNL static field reference that is the whole expression, such as `@a.Const@ACTIVE.code`. */
export function parseConstantReference(expression: string): ConstantReference | undefined {
  const match = REFERENCE.exec(expression.trim());
  return match ? { className: match[1], name: match[2], path: match[3].split('.').slice(1) } : undefined;
}

class SeveralFiles extends Error {
  constructor(readonly fullName: string, readonly files: JavaFile[]) {
    super();
  }
}

/** Reads constants. Files are read once, so another one is needed to see later changes in them. */
export class JavaConstants {
  /** The files of the classes loaded so far, by the full name of the class. */
  private readonly files = new Map<string, JavaFile[]>();
  private readonly loading = new Map<string, Promise<void>>();

  constructor(private readonly lookup: JavaSourceLookup) { }

  /** What `${expression}` writes into the SQL, for an expression that `parseConstantReference` accepts. */
  async read(expression: string): Promise<ConstantValue> {
    const reference = parseConstantReference(expression);
    if (!reference) {
      throw new Error(`Not a Java constant: ${expression}`);
    }
    for (let pass = 1; ; pass++) {
      const unloaded = new Set<string>();
      const value = this.evaluate(reference, new Map(), unloaded, { left: MAX_COMBINATIONS });
      const [fullName] = unloaded;
      if (fullName === undefined) {
        return value;
      }
      if (pass === MAX_PASSES) {
        return { problem: { kind: 'noSource', name: simpleName(fullName) } };
      }
      await Promise.all([...unloaded].map((name) => this.load(name)));
    }
  }

  /** Works with the classes that are loaded, and adds the others it asks for to `unloaded`. */
  private evaluate(
    reference: ConstantReference, chosen: Map<string, JavaFile>, unloaded: Set<string>, combinations: { left: number },
  ): ConstantValue {
    const { className, name, path } = reference;
    const classes = new JavaClasses((fullName) => {
      const files = this.files.get(fullName);
      if (!files) {
        unloaded.add(fullName);
        return undefined;
      }
      if (files.length > 1 && !chosen.has(fullName)) {
        throw new SeveralFiles(fullName, files);
      }
      return chosen.get(fullName) ?? files[0];
    });
    try {
      const type = classes.named(className);
      return type ? evaluateConstant(type, name, path, classes) : { problem: { kind: 'noSource', name: simpleName(className) } };
    } catch (error) {
      if (!(error instanceof SeveralFiles)) {
        throw error;
      }
      const { fullName, files } = error;
      const values = files.map((file) => (combinations.left-- > 0
        ? this.evaluate(reference, new Map([...chosen, [fullName, file]]), unloaded, combinations) : undefined));
      const [first] = values;
      const isSame = (value: ConstantValue | undefined) => first !== undefined && value !== undefined
        && ('text' in first ? 'text' in value && value.text === first.text : 'problem' in value);
      return first && values.every(isSame) ? first : { problem: { kind: 'differs', name: simpleName(fullName) } };
    }
  }

  private load(fullName: string): Promise<void> {
    const started = this.loading.get(fullName) ?? this.loadFiles(fullName);
    this.loading.set(fullName, started);
    return started;
  }

  private async loadFiles(fullName: string): Promise<void> {
    const name = simpleName(fullName);
    const packageName = fullName.slice(0, -name.length - 1);
    const texts = new Set(await this.lookup(name, packageName));
    this.files.set(fullName, [...texts].map((text) => readJavaFile(text, `${name}.java`))
      .filter((file) => file.packageName === packageName && file.types.some((type) => type.name === name)));
  }
}
