import type { ClassMembers, FieldDeclaration, JavaClass } from './javaSyntax';

/**
 * Adds the constructors, getters and setters that Lombok generates for the annotations of a class.
 * The arguments of the annotations are not read. They mostly change names and visibility, and code
 * that uses a member that does not exist would not compile.
 */
export function addLombokMembers(type: JavaClass, members: ClassMembers): void {
  const has = (...names: string[]) => names.some((name) => type.annotations.includes(name));
  const fields = members.fields.filter((field) => !field.isStatic && !field.name.startsWith('$'));
  if (has('Value')) {
    fields.forEach((field) => { field.isFinal ||= !field.annotations.includes('NonFinal'); });
  }

  const isNamed = has('AllArgsConstructor', 'RequiredArgsConstructor', 'NoArgsConstructor');
  const isImplied = !isNamed && members.constructors.length === 0;
  const all = fields.filter((field) => !(field.isFinal && field.value));
  const required = fields.filter((field) => !field.value && (field.isFinal || field.annotations.some((name) => /^nonnull$/i.test(name))));
  const addConstructor = (stored: FieldDeclaration[]) => members.constructors.push(generated(type, type.name, '', stored, stored));
  if (has('AllArgsConstructor') || (isImplied && has('Value'))) {
    addConstructor(all);
  }
  if (has('RequiredArgsConstructor') || (isImplied && has('Data'))) {
    addConstructor(required);
  }
  if (has('NoArgsConstructor')) {
    addConstructor([]);
  }

  const isWritten = (name: string) => members.methods.some((method) => method.name.toLowerCase() === name.toLowerCase());
  for (const field of fields) {
    const isFlag = field.type === 'boolean';
    // `boolean isActive` gets `isActive()` and `setActive(...)`.
    const property = isFlag ? field.name.replace(/^is(?=[^\p{Ll}])/u, '') : field.name;
    const suffix = property.charAt(0).toUpperCase() + property.slice(1);
    const wants = (annotation: string) => has(annotation) || field.annotations.includes(annotation);
    if ((has('Data', 'Value') || wants('Getter')) && !isWritten(`get${suffix}`) && !(isFlag && isWritten(`is${suffix}`))) {
      members.methods.push(generated(type, `${isFlag ? 'is' : 'get'}${suffix}`, field.type, [], [field]));
    }
    if (!field.isFinal && (has('Data') || wants('Setter')) && !isWritten(`set${suffix}`)) {
      members.methods.push(generated(type, `set${suffix}`, 'void', [field], [field]));
    }
  }

  // What these return is not worked out, but the ones of a superclass must not be taken instead.
  for (const [name, returnType, annotation] of [
    ['toString', 'String', 'ToString'], ['equals', 'boolean', 'EqualsAndHashCode'], ['hashCode', 'int', 'EqualsAndHashCode'],
  ]) {
    if (has('Data', 'Value', annotation) && !isWritten(name)) {
      members.methods.push({ ...generated(type, name, returnType, []), parameters: undefined });
    }
  }
}

function generated(owner: JavaClass, name: string, type: string, stored: FieldDeclaration[], lombok?: FieldDeclaration[]):
  ClassMembers['methods'][number] {
  return {
    owner, name, type, typeParameters: [], isStatic: false, isPrivate: false, isPublic: true,
    parameters: stored.map((field) => ({ name: field.name, type: field.type, varargs: false })),
    body: undefined, ...(lombok ? { lombok } : {}),
  };
}
