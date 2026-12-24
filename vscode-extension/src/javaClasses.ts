import { JavaClass, JavaFile, membersOf } from './javaSyntax';

/** Classes that every Java file can use without an import. No file in the workspace is looked for. */
const JAVA_LANG = new Set(['Boolean', 'Byte', 'CharSequence', 'Character', 'Class', 'Cloneable', 'Comparable', 'Deprecated', 'Double',
  'Enum', 'Error', 'Exception', 'Float', 'IllegalArgumentException', 'IllegalStateException', 'Integer', 'Iterable', 'Long', 'Math',
  'NullPointerException', 'Number', 'Object', 'Record', 'RuntimeException', 'Short', 'String', 'StringBuffer', 'StringBuilder', 'System',
  'Thread', 'Throwable']);

export interface Lineage {
  /** The class itself, its superclass, the superclass of that one and so on. */
  classes: JavaClass[];
  /** The first superclass without source, where `classes` ends. */
  missing?: string;
}

/** Finds the class that a name means, by the rules of Java. */
export class JavaClasses {
  private readonly superclasses = new Map<JavaClass, JavaClass | undefined>();

  /** `open` gives the file of a class that is not nested, by its full name, if there is source for it. */
  constructor(private readonly open: (fullName: string) => JavaFile | undefined) { }

  /** A class by its full name, such as `a.b.Status`, or `a.b.Outer$Inner` as MyBatis writes nested ones. */
  named(fullName: string): JavaClass | undefined {
    if (/^(java|javax|jakarta)\./.test(fullName)) {
      return undefined;
    }
    const parts = fullName.split(/[.$]/);
    // Names of packages are usually in lower case, so the first other name is that of the file.
    const first = parts.findIndex((part) => !/^[\p{Ll}_]/u.test(part));
    for (let end = first < 0 ? parts.length : first + 1; end <= parts.length; end++) {
      let type = this.open(parts.slice(0, end).join('.'))?.types.find((candidate) => candidate.name === parts[end - 1]);
      for (const nested of parts.slice(end)) {
        type = type && this.nested(type, nested);
      }
      if (type) {
        return type;
      }
    }
    return undefined;
  }

  /** The class that `name` means in the code of `from`. */
  find(name: string, from: JavaClass): JavaClass | undefined {
    return this.resolve(name, from, from.file);
  }

  /** Whether a class without source comes with Java, as far as the imports tell. */
  isJdk(name: string, from: JavaClass): boolean {
    return JAVA_LANG.has(name) || /^javax?\./.test(name)
      || from.file.imports.some((imported) => !imported.isStatic && /^javax?\./.test(imported.name)
        && (imported.onDemand || imported.name.endsWith(`.${name}`)));
  }

  superclassOf(type: JavaClass): JavaClass | undefined {
    if (!this.superclasses.has(type)) {
      // Set first, or two classes that extend each other would never end.
      this.superclasses.set(type, undefined);
      // The members of the class itself are not in scope in its `extends`.
      this.superclasses.set(type, type.superclass === undefined ? undefined : this.resolve(type.superclass, type.outer, type.file));
    }
    return this.superclasses.get(type);
  }

  lineage(type: JavaClass): Lineage {
    const classes = [type];
    for (;;) {
      const last = classes[classes.length - 1];
      const superclass = this.superclassOf(last);
      if (superclass && !classes.includes(superclass)) {
        classes.push(superclass);
        continue;
      }
      const hasOther = last.superclass !== undefined && !/^(java\.lang\.)?Object$/.test(last.superclass);
      return { classes, ...(hasOther ? { missing: last.superclass } : {}) };
    }
  }

  /** The interfaces a class has, also through its superclasses and other interfaces. */
  interfacesOf(type: JavaClass): JavaClass[] {
    const found = new Set<JavaClass>();
    const add = (owner: JavaClass): void => {
      for (const name of owner.interfaces) {
        const parent = this.resolve(name, owner.outer, owner.file);
        if (parent && !found.has(parent)) {
          found.add(parent);
          add(parent);
        }
      }
    };
    this.lineage(type).classes.forEach(add);
    return [...found];
  }

  private resolve(name: string, scope: JavaClass | undefined, file: JavaFile): JavaClass | undefined {
    const [first, ...rest] = name.split('.');
    if (rest.length > 0 && /^[\p{Ll}_]/u.test(first)) {
      return this.named(name);
    }
    let type = this.inScope(first, scope, file);
    for (const nested of rest) {
      type = type && this.nested(type, nested);
    }
    return type;
  }

  private inScope(name: string, scope: JavaClass | undefined, file: JavaFile): JavaClass | undefined {
    for (let outer = scope; outer; outer = outer.outer) {
      const type = outer.name === name ? outer : this.nested(outer, name);
      if (type) {
        return type;
      }
    }
    const inFile = file.types.find((type) => type.name === name);
    if (inFile) {
      return inFile;
    }
    const classImports = file.imports.filter((imported) => !imported.isStatic);
    const imported = classImports.find((candidate) => !candidate.onDemand && candidate.name.endsWith(`.${name}`));
    if (imported) {
      return this.named(imported.name);
    }
    if (JAVA_LANG.has(name)) {
      return undefined;
    }
    for (const prefix of [file.packageName, ...classImports.filter((candidate) => candidate.onDemand).map((candidate) => candidate.name)]) {
      const type = this.named(prefix ? `${prefix}.${name}` : name);
      if (type) {
        return type;
      }
    }
    return undefined;
  }

  private nested(outer: JavaClass, name: string): JavaClass | undefined {
    for (const type of this.lineage(outer).classes) {
      const nested = membersOf(type).types.find((candidate) => candidate.name === name);
      if (nested) {
        return nested;
      }
    }
    return undefined;
  }
}
