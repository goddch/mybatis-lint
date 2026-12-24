import type { JavaClasses } from './javaClasses';
import { PRIMITIVES, membersOf } from './javaSyntax';
import type { CallableDeclaration, JavaClass } from './javaSyntax';
import type { Value } from './javaValues';

/**
 * Finds which of several methods or constructors of the same name a call means. The static types of
 * the arguments are not known, only their values, so sometimes the answer is that it is not certain.
 */

/** The candidates, from the most derived class up, that the call may mean: none, one, or several when it is not certain. */
export function chooseCallable(candidates: CallableDeclaration[], args: Value[], classes: JavaClasses): CallableDeclaration[] {
  const sameCount = candidates.filter(({ parameters }) => !parameters || parameters.length === args.length);
  // The code compiles, so a single one is right, whatever its types are.
  const fitting = sameCount.length > 1 ? sameCount.filter((candidate) => accepts(candidate, args, classes)) : sameCount;
  if (fitting.length === 0) {
    return candidates.filter(({ parameters }) => parameters?.[parameters.length - 1]?.varargs && args.length >= parameters.length - 1);
  }
  const best = fitting.find((candidate) => fitting.every((other) => other === candidate || isBetter(candidate, other, args)));
  return best ? [best] : fitting;
}

/** The method that runs when `method` is called on an object of `type`; undefined when it is not certain. */
export function overridingMethod(
  method: CallableDeclaration, type: JavaClass, args: Value[], classes: JavaClasses,
): CallableDeclaration | undefined {
  for (const owner of classes.lineage(type).classes) {
    if (owner === method.owner) {
      return method;
    }
    const overriding = membersOf(owner).methods.filter((other) => other.name === method.name && !other.isStatic && !other.isPrivate
      && (!other.parameters || !method.parameters || (other.parameters.length === method.parameters.length
        && other.parameters.every(({ type: own }, i) => isSame(own, method.parameters![i].type)
          || isTypeParameter(method.parameters![i].type, method)))));
    const [found, another] = overriding.length > 1 ? overriding.filter((other) => accepts(other, args, classes)) : overriding;
    if (found) {
      return another ? undefined : found;
    }
  }
  return method;
}

function accepts(callable: CallableDeclaration, args: Value[], classes: JavaClasses): boolean {
  return !callable.parameters || callable.parameters.every(({ type, varargs }, i) => {
    const { kind } = args[i];
    // An array can be passed for `String...`, but the value of an array is never known.
    return kind === 'unknown' || (varargs ? kind === 'null' : isTypeParameter(type, callable) || acceptsValue(type, args[i], callable, classes));
  });
}

function acceptsValue(type: string, value: Value, { owner }: CallableDeclaration, classes: JavaClasses): boolean {
  const name = simpleName(type);
  switch (value.kind) {
    case 'null': return !PRIMITIVES.has(name);
    case 'string': return /^(String|CharSequence|Comparable|Serializable|Object)$/.test(name);
    case 'boolean': return /^(boolean|Boolean|Comparable|Serializable|Object)$/.test(name);
    case 'char': return /^(char|Character|int|long|float|double|Comparable|Serializable|Object)$/.test(name);
    case 'decimal': return /^(double|Double|Number|Comparable|Serializable|Object)$/.test(name);
    case 'integer': return /^(long|Long|float|double|Number|Comparable|Serializable|Object)$/.test(name)
      || (!value.isLong && /^(byte|Byte|short|Short|int|Integer)$/.test(name));
    case 'object': {
      if (PRIMITIVES.has(name) || /^(String|Boolean|Byte|Character|Short|Integer|Long|Float|Double)$/.test(name)) {
        return false; // These classes cannot be extended.
      }
      const wanted = name === 'Object' ? undefined : classes.find(type, owner);
      return !wanted || classes.lineage(value.type).classes.includes(wanted) || classes.interfacesOf(value.type).includes(wanted);
    }
    default: return true;
  }
}

/** Whether Java prefers `one`, or has no reason to prefer the other. */
function isBetter(one: CallableDeclaration, other: CallableDeclaration, args: Value[]): boolean {
  return !one.parameters || !other.parameters || one.parameters.every(({ type }, i) => {
    const otherType = other.parameters![i].type;
    return isSame(type, otherType) || (args[i].kind === 'string' && simpleName(type) === 'String') || isTypeParameter(otherType, other);
  });
}

function isTypeParameter(type: string, { typeParameters, owner }: CallableDeclaration): boolean {
  return typeParameters.includes(type) || owner.typeParameters.includes(type);
}

function isSame(one: string, other: string): boolean {
  return simpleName(one) === simpleName(other);
}

/** `Status` for `a.b.Status`. */
export function simpleName(name: string): string {
  return name.slice(name.lastIndexOf('.') + 1);
}
