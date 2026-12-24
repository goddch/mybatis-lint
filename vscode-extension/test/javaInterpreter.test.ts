import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JavaConstants } from '../src/javaConstants';
import { constantProblem } from '../src/sqlPreviewStrings';

/** Sources by class name. All are in package `a`, which is added to their first line. */
type Files = Record<string, string>;

/** What MyBatis writes for `${@a.Const@...}`, or in parentheses why it is not known. */
async function read(constant: string, files: Files): Promise<string> {
  const reader = new JavaConstants((name) => Promise.resolve(files[name] === undefined ? [] : [`package a; ${files[name]}`]));
  const value = await reader.read(`@a.Const@${constant}`);
  return 'text' in value ? value.text : `(${constantProblem(value.problem, 'en')})`;
}

/** The same for `${@a.Const@ACTIVE...}`, which is made with `new Status("1")`. */
const readStatus = (path: string, Status: string, others: Files = {}) => read(`ACTIVE${path}`, {
  Const: 'public class Const { public static final Status ACTIVE = new Status("1"); }', Status, ...others,
});

/** Compares what the constants of a class `Const` with these members become. */
async function check(members: string, expected: Record<string, string>, others: Files = {}): Promise<void> {
  const files = { Const: `public class Const { ${members}\n}`, ...others };
  for (const [constant, value] of Object.entries(expected)) {
    assert.equal(await read(constant, files), value, constant);
  }
}

/** A class whose constructor has these statements. */
const constructedBy = (statements: string, members = '') => `public class Status extends ValueObject {
  private String code;
  public Status(String code) {
    ${statements}
  }
  public String getCode() { return code; }
  public void setCode(String code) { this.code = code; }
  ${members}
}`;

const VALUE_OBJECT = `public abstract class ValueObject<T> {
  protected T value;
  protected ValueObject() { }
  protected ValueObject(T value) { this.value = value; }
  public T getValue() { return value; }
  protected void setValue(T value) { this.value = value; }
  protected void validate(T value) {
    if (value == null) { throw new IllegalArgumentException("value"); }
  }
}`;

// --- Superclasses ----------------------------------------------------------

test('reads an object whose class extends another one, with or without its source', async () => {
  const Status = constructedBy('this.code = code;');
  const known: Files[] = [{ ValueObject: 'public abstract class ValueObject { }' }, {}];
  for (const others of known) {
    assert.equal(await readStatus('.code', Status, others), '1');
    assert.equal(await readStatus('.getCode()', Status, others), '1');
  }
});

test('follows the constructors, fields and methods of superclasses', async () => {
  for (const statement of [
    'super(code);', 'value = code;', 'this.value = code;', 'super.value = code;', 'setValue(code);', 'this.setValue(code);',
    'super.setValue(code);', 'super(); validate(code); this.value = code;',
  ]) {
    const Status = `public class Status extends ValueObject<String> { public Status(String code) { ${statement} } }`;
    for (const path of ['.value', '.getValue()']) {
      assert.equal(await readStatus(path, Status, { ValueObject: VALUE_OBJECT }), '1', statement);
    }
  }
});

test('goes through a class in between, and generic parents', async () => {
  assert.equal(await readStatus('.value', 'public class Status extends Code { public Status(String code) { super(code + "0"); } }', {
    Code: 'abstract class Code extends ValueObject<Integer> { Code(String code) { super(Integer.valueOf(code)); } }',
    ValueObject: VALUE_OBJECT,
  }), '10');
});

test('follows overriding methods, and not private ones of the same name', async () => {
  const parent = (access: string) => `public abstract class ValueObject {
    private final String value;
    protected ValueObject(String value) { this.value = normalize(value); }
    public String getValue() { return value; }
    ${access} String normalize(String value) { return value; }
  }`;
  const child = (access: string) => `public class Status extends ValueObject {
    public Status(String code) { super(code); }
    ${access} String normalize(String value) { return "S" + value; }
  }`;
  assert.equal(await readStatus('.value', child('@Override protected'), { ValueObject: parent('protected') }), 'S1');
  assert.equal(await readStatus('.value', child('private'), { ValueObject: parent('private') }), '1');
});

test('gives fields their values after the constructor of the superclass, as Java does', async () => {
  const Status = `public class Status extends ValueObject {
    private String code = "0";
    private String kind;
    { kind = "k" + code; }
    public Status(String code) { super(code); this.kind += "!"; }
    @Override protected void init(String code) { this.code = code; }
  }`;
  const ValueObject = 'class ValueObject { ValueObject(String code) { init(code); } protected void init(String code) { } }';
  assert.equal(await readStatus('.code', Status, { ValueObject }), '0');
  assert.equal(await readStatus('.kind', Status, { ValueObject }), 'k0!');
});

test('keeps fields of the same name apart', async () => {
  const Status = `public class Status extends ValueObject {
    private final String code;
    public Status(String code) { super("parent"); this.code = code; }
    public String getOwn() { return code; }
  }`;
  const ValueObject = `public class ValueObject {
    private final String code;
    ValueObject(String code) { this.code = code; }
    public String getInherited() { return code; }
  }`;
  assert.equal(await readStatus('.code', Status, { ValueObject }), '1');
  assert.equal(await readStatus('.own', Status, { ValueObject }), '1');
  assert.equal(await readStatus('.inherited', Status, { ValueObject }), 'parent');
});

test('tells that the source of a superclass is missing only when the value depends on it', async () => {
  const Status = constructedBy('super(code); this.code = code;', 'private String text; { text = getLabel(); }');
  assert.equal(await readStatus('.code', Status), '1');
  assert.equal(await readStatus('.value', Status), '(The source of ValueObject was not found.)');
  assert.equal(await readStatus('.text', Status), '(The source of ValueObject was not found.)');
  assert.equal(await readStatus('', Status), '(The source of ValueObject was not found.)');
  // What the class itself stores in the superclass is known, unless its type may change it.
  for (const [statement, expected] of [
    ['setValue(code);', '1'], ['this.value = code;', '1'], ['this.value = 1;', '(The source of ValueObject was not found.)'],
    ['this.value = code; putAll();', '(The source of ValueObject was not found.)'],
  ]) {
    assert.equal(await readStatus('.value', constructedBy(statement)), expected, statement);
  }
});

// --- Constructors ----------------------------------------------------------

test('goes past checks and other harmless calls in the constructor', async () => {
  const known: Files[] = [{ ValueObject: VALUE_OBJECT }, {}];
  for (const statements of [
    'if (code == null) { throw new IllegalArgumentException("code"); } this.code = code;',
    'if (code != null && !code.isEmpty()) this.code = code; else throw new IllegalArgumentException();',
    'if (!Checker.isValid(code)) { String message = "code"; throw new IllegalArgumentException(message); } this.code = code;',
    'validate(code); this.code = code;',
    'Validate.notBlank(code, "code"); this.code = code;',
    'this.code = Objects.requireNonNull(code);',
    'this.code = java.util.Objects.requireNonNull(code, "code");',
    'this.code = StringUtils.isEmpty(code) ? "" : code;',
    'this.code = code; Registry.register(this);',
    'LOG.debug("made {}", code); this.code = code;',
    'assert code != null; this.code = code;',
    'for (char each : code.toCharArray()) { if (!Character.isDigit(each)) { throw new IllegalArgumentException(); } } this.code = code;',
    'final String trimmed = code.trim(); this.code = trimmed;',
    'String padded = " " + code; padded = padded.substring(1); this.code = padded;',
    'setCode(code);',
    'this(code, false); } private Status(String code, boolean isOld) { this.code = isOld ? "0" : code;',
  ]) {
    for (const others of known) {
      assert.equal(await readStatus('.code', constructedBy(statements), others), '1', statements);
    }
  }
});

test('gives nothing when code that is not followed may change the value', async () => {
  const line = '(Line 4 of Status.java could not be followed.)';
  const settings = '(The source of Settings was not found.)';
  for (const [statements, expected] of [
    ['this.code = code; if (Settings.isOld()) { this.code = "0"; }', settings],
    ['if (Settings.isOld()) { return; } this.code = code;', settings],
    ['this.code = Settings.isOld() ? "0" : code;', settings],
    ['this.code = code; if (Settings.isOld() && change()) { }', settings],
    ['this.code = code; Settings.fill(this);', settings],
    ['this.code = Settings.PREFIX + code;', settings],
    ['this.code = code; while (this.code.length() < 3) { this.code = "0" + this.code; }', line],
    ['this.code = code; for (int i = 0; i < 2; i++) { change(); }', line],
    ['this.code = code; try { this.code = "0"; } finally { }', line],
    ['this.code = code; switch (code) { case "1": setCode("0"); break; default: }', line],
    ['this.code = code; Runnable change = () -> this.code = "0"; change.run();', line],
    ['this.code = code; new Thread() { public void run() { change(); } }.start();', line],
    ['String[] parts = { code }; this.code = parts[0];', line],
    ['throw new IllegalStateException();', line],
  ]) {
    assert.equal(await readStatus('.code', constructedBy(statements, 'private boolean change() { setCode("0"); return true; }')),
      expected, statements);
  }
});

test('keeps final fields when other code gets the object', async () => {
  const Status = `public class Status {
    private final String code;
    private String label = "x";
    public Status(String code) { this.code = code; Settings.fill(this); }
  }`;
  assert.equal(await readStatus('.code', Status), '1');
  assert.equal(await readStatus('.label', Status), '(The source of Settings was not found.)');
});

test('picks the constructor by the types of the arguments', async () => {
  const Status = `public class Status {
    private final String code;
    public Status(String code) { this.code = code; }
    public Status(Integer code) { this(String.valueOf(code + 1)); }
    public Status(String code, String... more) { this.code = "more"; }
    public Status(Status other) { this.code = other.code + "!"; }
  }`;
  await check(`static final Status TEXT = new Status("1"), NUMBER = new Status(1), COPY = new Status(TEXT);
    static final Status EITHER = new Status((String) null);`, {
    'TEXT.code': '1', 'NUMBER.code': '2', 'COPY.code': '1!', 'EITHER.code': '(Line 2 of Const.java could not be followed.)',
  }, { Status });
});

test('makes objects of nested classes and without a constructor', async () => {
  await check(`
    private static final String CODE = "1";
    static final Status ACTIVE = new Status(CODE), CLOSED = Status.of("2");
    static final Defaults DEFAULTS = new Defaults();
    static class Status {
      private final String code;
      private Status(String code) { this.code = code + SUFFIX; }
      static Status of(String code) { return new Status(code); }
    }
    static class Defaults { String code = "d"; String none; int zero; Status status = new Status("0"); }
    private static final String SUFFIX = "!";`, {
    'ACTIVE.code': '1!', 'CLOSED.code': '2!', 'DEFAULTS.code': 'd', 'DEFAULTS.status.code': '0!',
    'DEFAULTS.none': '(Defaults.none has no value.)', 'DEFAULTS.zero': '(Defaults.zero has no value.)',
  });
});

test('reads objects of Lombok classes', async () => {
  await check(`
    static final Status ACTIVE = new Status("1", "a");
    static final Flag FLAG = new Flag();
    static { FLAG.setName("changed"); }`, {
    'ACTIVE.code': '1', 'ACTIVE.getLabel()': 'a', 'ACTIVE.on': 'true', 'ACTIVE.isOn()': 'true',
    'ACTIVE': '(The text of Status is not known, because its toString() could not be read.)',
    'FLAG.name': '(Line 4 of Const.java could not be followed.)', 'FLAG.kind': 'k',
  }, {
    Status: '@lombok.Value public class Status { String code; String label; boolean on = true; }',
    Flag: '@Getter @Setter public class Flag { private String name = "n"; private final String kind = "k"; }',
  });
});

// --- Getters ---------------------------------------------------------------

test('reads properties as OGNL does: getters first, then other public methods, then fields', async () => {
  const Status = `public class Status {
    private final String code;
    private final String plain = "field";
    public Status(String code) { this.code = code; }
    public String getCode() { return "S" + code; }
    public String label() { return "label"; }
    public String getFullName() { return "full"; }
    String hidden = "field"; String hidden() { return "method"; }
    boolean isOpen() { return false; } public String getOpen() { return "public"; }
    boolean isShut() { return false; }
    public static String getKind() { return "static"; }
    public String getOther(int i) { return "with a parameter"; }
    static final String OTHER = "static";
  }`;
  for (const [path, expected] of [
    ['code', 'S1'], ['getCode()', 'S1'], ['plain', 'field'], ['label', 'label'], ['label()', 'label'], ['fullname', 'full'],
    ['hidden', 'field'], ['hidden()', 'method'], ['open', 'public'], ['shut', 'false'], ['kind', 'static'],
    ['other', '(Status has no other.)'], ['getOther()', '(Status has no getOther().)'], ['OTHER', '(Status has no OTHER.)'],
    ['code.length()', '2'], ['code.missing', '(Status.code has no missing.)'],
  ]) {
    assert.equal(await readStatus(`.${path}`, Status), expected, path);
  }
});

test('follows getters that do more than return a field', async () => {
  const Status = `public class Status implements Labelled {
    private final String code;
    private String cached;
    public Status(String code) { this.code = code; }
    public String getCode() { return code; }
    public String getCached() { if (cached == null) { cached = "c" + code; } return cached; }
    public String getName() { if ("1".equals(code)) { return "active"; } return "closed"; }
    public int getNumber() { int number = Integer.parseInt(code); number++; return number * 10; }
    public String getUnknown() { for (;;) { return code; } }
  }`;
  const others = { Labelled: 'interface Labelled { String getCode(); default String getLabel() { return "<" + getCode() + ">"; } }' };
  for (const [path, expected] of [
    ['cached', 'c1'], ['name', 'active'], ['number', '20'], ['label', '<1>'],
    ['unknown', '(Line 9 of Status.java could not be followed.)'],
  ]) {
    assert.equal(await readStatus(`.${path}`, Status, others), expected, path);
  }
});

test('writes an object itself with its toString()', async () => {
  const withText = (text: string) => constructedBy('this.code = code;', text);
  assert.equal(await readStatus('', withText('@Override public String toString() { return code; }')), '1');
  assert.equal(await readStatus('', withText(''), {
    ValueObject: 'abstract class ValueObject { abstract String getCode(); public String toString() { return "<" + getCode() + ">"; } }',
  }), '<1>');
  assert.equal(await readStatus('', withText(''), { ValueObject: 'abstract class ValueObject { }' }),
    '(The text of Status is not known, because its toString() could not be read.)');
  assert.equal(await readStatus('', withText('public String toString() { return null; }')), '(Status.toString() has no value.)');
});

test('reads constants of an enum', async () => {
  const Status = `public enum Status {
    ACTIVE("1"), CLOSED("2") { }, @Deprecated OTHER;
    private final String code;
    Status() { this("9"); }
    Status(String code) { this.code = code; }
    public String getCode() { return code; }
  }`;
  await check('static final Status ACTIVE = Status.ACTIVE, OTHER = Status.OTHER, CLOSED = Status.CLOSED; static final Kind KIND = Kind.A;', {
    'ACTIVE': 'ACTIVE', 'ACTIVE.code': '1', 'ACTIVE.name()': 'ACTIVE', 'ACTIVE.name': 'ACTIVE', 'OTHER.code': '9', 'OTHER.ordinal()': '2',
    'CLOSED.code': '(Line 2 of Status.java could not be followed.)', 'KIND': 'kind',
  }, { Status, Kind: 'enum Kind { A; @Override public String toString() { return "kind"; } }' });
});

// --- Constants and static code ---------------------------------------------

test('takes the order of static fields into account', async () => {
  await check(`
    static final String BEFORE = "<" + Const.INLINED + ">", TOO_EARLY = "<" + Const.MADE + ">";
    static final String INLINED = "i" + 1, MADE = String.valueOf("m");
    static final String AFTER = "<" + MADE + ">", ITSELF = Const.ITSELF + "x";
    static final String OUTSIDE = Other.CODE;`, {
    BEFORE: '<i1>', TOO_EARLY: '(Const.MADE has no value.)', AFTER: '<m>', ITSELF: '(Const.ITSELF has no value.)',
    OUTSIDE: '1', MISSING: '(Const has no MISSING.)',
  }, { Other: 'class Other { static final String CODE = Const.AFTER.length() > 0 ? "1" : "2"; }' });
});

test('knows an object again that static code only reads or registers', async () => {
  for (const later of [
    'static { MAP.put(ACTIVE.getCode(), ACTIVE); }',
    'static { for (Status each : List.of(ACTIVE)) { MAP.put(each.getCode(), each); } }',
    'static { List.of(ACTIVE).forEach((each) -> MAP.put(each.getCode(), each)); }',
    'static { register(ACTIVE); } private static void register(Status status) { MAP.put(status.getCode(), status); }',
    'static final List<Status> ALL = Collections.unmodifiableList(Arrays.asList(ACTIVE));',
    'static final Status OTHER = new Status(ACTIVE.getCode()); static { OTHER.setCode("2"); }',
  ]) {
    await check(`static final Map<String, Status> MAP = new HashMap<>(); static final Status ACTIVE = new Status("1"); ${later}`,
      { 'ACTIVE.code': '1' }, { Status: constructedBy('this.code = code;') });
  }
});

test('gives nothing for an object that static code may change', async () => {
  for (const later of [
    'static { ACTIVE.setCode("2"); }',
    'static { init(); } private static void init() { ACTIVE.setCode("2"); }',
    'static { for (Status each : List.of(ACTIVE)) { each.init(); } }',
    'static { List.of(ACTIVE).forEach((each) -> each.init()); }',
    'static { List.of(ACTIVE).forEach(Status::init); }',
    'static { for (String key : KEYS) { MAP.put(key, ACTIVE); MAP.get(key).setCode("2"); } }',
    'static { Settings.fill(ACTIVE); }',
    'static final Status SAME = ACTIVE.init();',
    'static final Object NONE = Settings.fill(ACTIVE);',
  ]) {
    const value = await read('ACTIVE.code', {
      Const: `class Const { static final Map<String, Status> MAP = new HashMap<>(); static final Status ACTIVE = new Status("1"); ${later} }`,
      Status: constructedBy('this.code = code;', 'Status init() { this.code = "2"; return this; }'),
    });
    assert.match(value, /^\((Line 1 of Const\.java could not be followed|The source of Settings was not found)\.\)$/, later);
  }
});

test('reads constants of superclasses, interfaces and static imports', async () => {
  const files = {
    Const: `import static a.Codes.*; import static a.Other.NAME;
      class Const extends Base implements Marker { static final String ALL = INHERITED + MARKER + CODE + NAME + codeOf(1); }`,
    Base: 'class Base { static final String INHERITED = "b"; }',
    Marker: 'interface Marker { String MARKER = "m"; }',
    Codes: 'class Codes { static final String CODE = "c"; static String codeOf(int i) { return CODE + i; } }',
    Other: 'class Other { static final String NAME = "n"; }',
  };
  assert.equal(await read('ALL', files), 'bmcnc1');
  assert.equal(await read('INHERITED', files), 'b');
  assert.equal(await read('NAME', { Const: 'import static lib.Codes.CODE; class Const { static final String NAME = CODE; }' }),
    '(The source of Codes was not found.)');
});

// --- Expressions -----------------------------------------------------------

test('works out expressions as Java does', async () => {
  await check(`
    static final boolean ON = !false && 1 < 2 || false;
    static final int LEVEL = 10 - 2 * 3, LAST = LEVEL % 3;
    static final String CHOSEN = ON ? "on" : null, TEXT = "x" + LEVEL + LAST + 'c' + ON + 5L;
    static final Object WIDE = ON ? 1 : 2.5, LETTER = ON ? 'a' : 0;
    static final byte SMALL = (byte) 200; static final double RATIO = 1.5, WHOLE = 1;`, {
    ON: 'true', LEVEL: '4', LAST: '1', CHOSEN: 'on', TEXT: 'x41ctrue5', RATIO: '1.5',
    WIDE: '(Line 5 of Const.java could not be followed.)', LETTER: '(Line 5 of Const.java could not be followed.)',
    SMALL: '(Line 6 of Const.java could not be followed.)', WHOLE: '(Line 6 of Const.java could not be followed.)',
  });
});

test('does not evaluate the side that Java skips', async () => {
  await check(`
    static final boolean SKIPPED = true || Settings.isOld(), NEEDED = false || Settings.isOld();
    static final String CHOSEN = true ? "1" : Settings.NAME;`, {
    SKIPPED: 'true', NEEDED: '(The source of Settings was not found.)', CHOSEN: '1',
  });
});

test('stops following code that does not end', async () => {
  await check(`
    static final String GROWING = grow("ab"), ENDLESS = again("1");
    static String grow(String text) { return grow(text + text); }
    static String again(String text) { return again(text); }
    static final Node NODE = new Node();
    static class Node { Node next = new Node(); String code = "1"; }`, {
    GROWING: '(Line 3 of Const.java could not be followed.)', ENDLESS: '(Line 4 of Const.java could not be followed.)',
    'NODE.code': '(Line 6 of Const.java could not be followed.)',
  });
});
