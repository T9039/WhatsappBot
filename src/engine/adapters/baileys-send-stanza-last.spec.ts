import * as fs from 'fs';
import * as path from 'path';
import * as ts from 'typescript';

/**
 * mapSendRefusal reports a send that failed on a closed connection as one that sent nothing, which a client
 * may then retry. That is only true while the installed library writes the message stanza as the last
 * thing a send awaits: a later awaited socket step could fail on the same closed connection after the
 * message already went out, and the retry would deliver it twice. This reads the library as installed, so
 * an upgrade that awaits anything after the stanza fails here instead of duplicating messages.
 */
describe('Baileys sendMessage writes the message stanza last', () => {
  const file = path.join(__dirname, '../../../node_modules/@whiskeysockets/baileys/lib/Socket/messages-send.js');
  const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);

  const isFunction = (node: ts.Node): node is ts.FunctionLikeDeclaration =>
    ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node);

  /** Whether `node` is a function called in place, as `await (async () => { ... })()`, not a callback left running. */
  function isIife(node: ts.Node): boolean {
    let expression = node;
    while (ts.isParenthesizedExpression(expression.parent)) expression = expression.parent;
    const call = expression.parent;
    return !!call && ts.isCallExpression(call) && call.expression === expression;
  }

  const isCallback =
    (root: ts.Node) =>
    (node: ts.Node): boolean =>
      node !== root && isFunction(node) && !isIife(node);

  /** Every node under `root` matching `match`, not descending into `skip`. */
  function collect<T extends ts.Node>(
    root: ts.Node,
    match: (node: ts.Node) => node is T,
    skip: (node: ts.Node) => boolean = () => false,
  ) {
    const found: T[] = [];
    const visit = (node: ts.Node): void => {
      if (match(node)) found.push(node);
      if (!skip(node)) ts.forEachChild(node, visit);
    };
    ts.forEachChild(root, visit);
    return found;
  }

  /** The function a library binding names, as `const name = async () => ...` or `name: async () => ...`. */
  function named(name: string): ts.FunctionLikeDeclaration {
    const bindings = collect(
      source,
      (node): node is ts.VariableDeclaration | ts.PropertyAssignment =>
        (ts.isVariableDeclaration(node) || ts.isPropertyAssignment(node)) &&
        node.name.getText(source) === name &&
        !!node.initializer &&
        isFunction(node.initializer),
    );
    expect(bindings).toHaveLength(1);
    return bindings[0].initializer as ts.FunctionLikeDeclaration;
  }

  /** Awaits that run in `fn` itself or in an inline async IIFE, not in a callback it creates. */
  const ownAwaits = (fn: ts.FunctionLikeDeclaration): ts.AwaitExpression[] =>
    collect(fn, ts.isAwaitExpression, isCallback(fn));

  /** Strips parentheses around an expression. */
  function unwrap(node: ts.Expression): ts.Expression {
    let current = node;
    while (ts.isParenthesizedExpression(current)) current = current.expression;
    return current;
  }

  /** Whether `node` is inside `root`. */
  function isInside(node: ts.Node, root: ts.Node): boolean {
    for (let current: ts.Node | undefined = node; current; current = current.parent) {
      if (current === root) return true;
    }
    return false;
  }

  /** Whether an awaited step's rejection is swallowed by a catch that does not rethrow it. */
  function isCaught(awaited: ts.AwaitExpression): boolean {
    for (let node: ts.Node | undefined = awaited.parent; node; node = node.parent) {
      if (
        ts.isTryStatement(node) &&
        node.catchClause &&
        awaited.getStart(source) >= node.tryBlock.getStart(source) &&
        awaited.getEnd() <= node.tryBlock.getEnd()
      ) {
        if (collect(node.catchClause.block, ts.isThrowStatement).length === 0) return true;
      }
    }
    return false;
  }

  /** Whether `later` is in the opposite branch of an if/else from `step`. */
  function inAlternateBranch(step: ts.Node, later: ts.Node): boolean {
    for (let node: ts.Node | undefined = step.parent; node; node = node.parent) {
      if (!ts.isIfStatement(node) || !node.elseStatement) continue;
      const stepInThen = isInside(step, node.thenStatement);
      const stepInElse = isInside(step, node.elseStatement);
      const laterInThen = isInside(later, node.thenStatement);
      const laterInElse = isInside(later, node.elseStatement);
      if ((stepInThen && laterInElse) || (stepInElse && laterInThen)) return true;
    }
    return false;
  }

  /** Whether `later` runs after `step`'s block has already returned or thrown. */
  function isPastExit(step: ts.Node, later: ts.Node): boolean {
    for (let node: ts.Node | undefined = step.parent; node; node = node.parent) {
      if (!ts.isBlock(node)) continue;
      const owner = [...node.statements].reverse().find(statement => isInside(step, statement));
      if (!owner) continue;
      for (let i = node.statements.indexOf(owner) + 1; i < node.statements.length; i++) {
        const statement = node.statements[i];
        if (!ts.isReturnStatement(statement) && !ts.isThrowStatement(statement)) continue;
        const beforeExit =
          later.getStart(source) >= node.getStart(source) && later.getEnd() <= statement.getStart(source);
        if (!beforeExit) return true;
      }
    }
    return false;
  }

  /** Whether `later` is in the catch block that recovers from a rejection of `step`. */
  function isInRecoveryCatch(step: ts.AwaitExpression, later: ts.AwaitExpression): boolean {
    for (let node: ts.Node | undefined = step.parent; node; node = node.parent) {
      if (
        ts.isTryStatement(node) &&
        node.catchClause &&
        isInside(step, node.tryBlock) &&
        isInside(later, node.catchClause)
      ) {
        return true;
      }
    }
    return false;
  }

  /** Awaited steps that can still run and reject after `step` in `outer`. */
  function unsafeAwaitsAfter(step: ts.AwaitExpression, outer: ts.FunctionLikeDeclaration): ts.AwaitExpression[] {
    return ownAwaits(outer).filter(
      awaited =>
        awaited.getStart(source) > step.getEnd() &&
        !inAlternateBranch(step, awaited) &&
        !isPastExit(step, awaited) &&
        !isInRecoveryCatch(step, awaited) &&
        !isCaught(awaited),
    );
  }

  const awaitedCall =
    (callees: string[]) =>
    (node: ts.Node): node is ts.AwaitExpression =>
      ts.isAwaitExpression(node) &&
      ts.isCallExpression(node.expression) &&
      callees.includes(node.expression.expression.getText(source));

  it('relayMessage only hands the send to relayMessageInternal', () => {
    const relayMessage = named('relayMessage');
    const calls = collect(
      relayMessage,
      (node): node is ts.CallExpression =>
        ts.isCallExpression(node) && node.expression.getText(source) === 'relayMessageInternal',
    );
    expect(calls).toHaveLength(2);
    expect(ownAwaits(relayMessage)).toEqual([]);
  });

  it('relayMessageInternal awaits the stanza write last on every branch', () => {
    const relayMessageInternal = named('relayMessageInternal');
    const writes = collect(
      relayMessageInternal,
      awaitedCall(['sendNode', 'sendWithAckTracking']),
      isCallback(relayMessageInternal),
    );

    // The newsletter reaction and message branches, then the tracked and untracked regular branches.
    expect(writes).toHaveLength(4);
    for (const write of writes) {
      expect((write.expression as ts.CallExpression).arguments[0].getText(source)).toBe('stanza');
      expect(unsafeAwaitsAfter(write, relayMessageInternal).map(awaited => awaited.getText(source))).toEqual([]);
    }
    expect(
      writes.filter(write => (write.expression as ts.CallExpression).expression.getText(source) === 'sendNode'),
    ).toHaveLength(1);
    expect(
      writes.filter(
        write => (write.expression as ts.CallExpression).expression.getText(source) === 'sendWithAckTracking',
      ),
    ).toHaveLength(3);
  });

  it('sendWithAckTracking settles the stanza write, and only waits for an ack on mutations', () => {
    const sendWithAckTracking = named('sendWithAckTracking');
    const sends = collect(
      sendWithAckTracking,
      (node): node is ts.CallExpression =>
        ts.isCallExpression(node) &&
        node.expression.getText(source) === 'sendNode' &&
        node.arguments[0]?.getText(source) === 'stanza',
      isCallback(sendWithAckTracking),
    );
    expect(sends).toHaveLength(2);
    const fallback = sends.find(send => ts.isAwaitExpression(send.parent));
    const tracked = sends.find(send => !ts.isAwaitExpression(send.parent));
    expect(fallback).toBeDefined();
    expect(tracked).toBeDefined();
    expect(unsafeAwaitsAfter(fallback as unknown as ts.AwaitExpression, sendWithAckTracking)).toEqual([]);

    const sendAwait = ownAwaits(sendWithAckTracking).find(awaited => awaited.getText(source).includes('sending'));
    expect(sendAwait).toBeDefined();
    const branch = unwrap(sendAwait!.expression);
    expect(ts.isConditionalExpression(branch)).toBe(true);
    const conditional = branch as ts.ConditionalExpression;
    expect(conditional.whenFalse.getText(source)).toBe('sending');
    expect(conditional.whenTrue.getText(source)).toContain('Promise.all([sending, waitForAck(entry)])');
    expect(unsafeAwaitsAfter(sendAwait!, sendWithAckTracking)).toEqual([]);
  });

  it('sendMessage awaits nothing rejectable after relayMessageInternal except non-failing status mentions', () => {
    const sendMessage = named('sendMessage');
    const relays = collect(sendMessage, awaitedCall(['relayMessageInternal']), isCallback(sendMessage));

    expect(relays).toHaveLength(2);
    const later = relays.map(relay => unsafeAwaitsAfter(relay, sendMessage).map(awaited => awaited.getText(source)));
    expect(later).toEqual([[], ['await sendStatusMentionNotices(fullMsg.key, statusMentions)']]);
    const notices = named('sendStatusMentionNotices');
    expect(
      collect(
        notices,
        (node): node is ts.CallExpression =>
          ts.isCallExpression(node) && node.expression.getText(source) === 'Promise.allSettled',
      ),
    ).toHaveLength(1);
    expect(collect(notices, ts.isThrowStatement)).toHaveLength(0);
  });
});
