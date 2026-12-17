// Plan 177 — S1 router: the rules must decide without guessing.
//
// The grill's two hard rules are under test here:
//   * quote, don't think  -> the decision carries the user's text, and the
//                            router has no way to return a rewritten one
//   * never guess         -> an ambiguous or missing target escalates
//
// The tables below double as the labelled set slice 2.6 calibrates the
// embedding threshold against.
import 'package:app/data/manager/s1_router.dart';
import 'package:flutter_test/flutter_test.dart';

const _relay = RouteTarget(
  epk: 'epk-pc',
  roomId: 'relay',
  label: 'relay',
  repoPath: '/home/me/source/pi/relay',
  live: true,
);
const _app = RouteTarget(
  epk: 'epk-pc',
  roomId: 'app',
  label: 'app',
  repoPath: '/home/me/source/pi/app',
  live: false,
);
const _cockpit = RouteTarget(
  epk: 'epk-pc',
  roomId: 'cockpit',
  label: 'cockpit',
  repoPath: '/home/me/source/pi/cockpit',
  live: true,
);

const _inventory = [_relay, _app, _cockpit];

void main() {
  group('status — answered from the ledger, never by a model', () {
    for (final text in [
      'status',
      'what is my status',
      'Status?',
      'in flight',
      'what is in flight',
      'what is running',
      'what do things stand',
    ]) {
      test("'$text' → status", () {
        final d = route(text, _inventory);
        expect(d.intent, ManagerIntent.status);
        expect(d.decidedBy, 'rule');
        expect(d.confidence, 1);
      });
    }

    test("'status of relay' is a status request, not a delegation", () {
      // The control verb wins over the room name: the user is asking about
      // relay, not talking to it.
      final d = route('status of relay', _inventory);
      expect(d.intent, ManagerIntent.status);
      expect(d.target, isNull);
    });
  });

  group('queue management', () {
    test("'queue' lists", () {
      final d = route('queue', _inventory);
      expect(d.intent, ManagerIntent.queueManage);
      expect(d.argument, isNull);
    });

    test("'show queue' lists", () {
      expect(route('show queue', _inventory).intent, ManagerIntent.queueManage);
    });

    test("'queue drop q3' carries the id as the argument", () {
      final d = route('queue drop q3', _inventory);
      expect(d.intent, ManagerIntent.queueManage);
      expect(d.argument, 'drop q3');
    });
  });

  group('delegation by explicit target', () {
    test("'tell relay to add a health endpoint' → relay", () {
      final d = route('tell relay to add a health endpoint', _inventory);
      expect(d.intent, ManagerIntent.delegate);
      expect(d.target, _relay);
      expect(d.confidence, 1);
      expect(d.urgency, DelegationUrgency.normal);
    });

    test("'ask cockpit: why does the build fail?' → cockpit", () {
      final d = route('ask cockpit: why does the build fail?', _inventory);
      expect(d.intent, ManagerIntent.delegate);
      expect(d.target, _cockpit);
    });

    test("a room that is offline is still a valid target", () {
      // Delegating to app while it is dark queues the row; it is not an
      // error and not a reason to escalate.
      final d = route('send to app: bump the version', _inventory);
      expect(d.intent, ManagerIntent.delegate);
      expect(d.target, _app);
      expect(d.target!.live, isFalse);
    });

    test("the repo folder name routes when it differs from the room", () {
      final d = route('tell relay to add a health endpoint', [
        const RouteTarget(
          epk: 'x',
          roomId: 'main',
          label: 'main',
          repoPath: '/srv/repos/relay',
        ),
      ]);
      expect(d.intent, ManagerIntent.delegate);
      expect(d.target!.roomId, 'main');
    });

    test("'urgent' raises the urgency and changes nothing else", () {
      final d = route('tell relay to add a health endpoint, urgent', _inventory);
      expect(d.urgency, DelegationUrgency.high);
      expect(d.target, _relay);
    });

    test("'asap', 'now' and 'immediately' are urgent too", () {
      for (final w in ['asap', 'right now', 'immediately']) {
        final d = route('tell relay to ship it $w', _inventory);
        expect(d.urgency, DelegationUrgency.high, reason: w);
      }
    });
  });

  group('never guess', () {
    test('empty text escalates', () {
      expect(route('   ', _inventory).intent, ManagerIntent.escalate);
    });

    test('two targets named in one sentence escalate', () {
      final d = route('tell relay and cockpit to sync', _inventory);
      expect(d.intent, ManagerIntent.escalate);
      expect(d.target, isNull);
    });

    test('an unknown target escalates rather than picking the closest', () {
      final d = route('tell rel to add a health endpoint', _inventory);
      expect(d.intent, ManagerIntent.escalate);
      expect(d.target, isNull);
    });

    test('a room name inside a longer word is not a match', () {
      // `app` must not match "apply"; `relay` must not match "relay-app".
      final a = route('apply the migration to cockpit', _inventory);
      expect(a.target, _cockpit);
      final b = route('tell relay-app to deploy', _inventory);
      expect(b.intent, ManagerIntent.escalate);
    });

    test('free-form prose with no target and several candidates escalates', () {
      final d = route('the build is red again, please have a look', _inventory);
      expect(d.intent, ManagerIntent.escalate);
      expect(d.confidence, lessThan(0.5));
    });

    test('with exactly one possible recipient, "tell it" is unambiguous', () {
      final d = route('tell it to run the tests', [_relay]);
      expect(d.intent, ManagerIntent.delegate);
      expect(d.target, _relay);
      expect(d.confidence, 0.9);
    });
  });

  group('session control and navigation', () {
    test("'stop relay' → sessionControl for relay", () {
      final d = route('stop relay', _inventory);
      expect(d.intent, ManagerIntent.sessionControl);
      expect(d.argument, 'stop');
      expect(d.target, _relay);
    });

    test("'restart the app' tolerates 'the'", () {
      final d = route('restart the app', _inventory);
      expect(d.intent, ManagerIntent.sessionControl);
      expect(d.argument, 'restart');
      expect(d.target, _app);
    });

    test("'open cockpit' navigates", () {
      final d = route('open cockpit', _inventory);
      expect(d.intent, ManagerIntent.navigate);
      expect(d.target, _cockpit);
    });

    test("'open nothing-i-know' escalates: never open something else", () {
      final d = route('open nothing-i-know', _inventory);
      expect(d.intent, ManagerIntent.escalate);
      expect(d.target, isNull);
    });
  });

  group('queue command', () {
    test('nothing, "list" and "show" all mean: show the queue', () {
      for (final raw in [null, '', '  ', 'list', 'show', 'LIST']) {
        final c = QueueCommand.parse(raw);
        expect(c.drop, isFalse, reason: '$raw');
        expect(c.understood, isTrue, reason: '$raw');
      }
    });

    test('"drop q3" names the entry; drop, remove and rm all work', () {
      for (final raw in ['drop q3', 'Remove Q3', 'rm q12']) {
        final c = QueueCommand.parse(raw);
        expect(c.drop, isTrue, reason: raw);
        expect(c.understood, isTrue, reason: raw);
      }
      expect(QueueCommand.parse('drop q3').id, 'q3');
      expect(QueueCommand.parse('rm q12').id, 'q12');
    });

    test('anything else is not understood, so nothing is removed', () {
      // No id, a number without the q, a whole sentence, or a mass command:
      // none of these may delete the user's words on a guess.
      for (final raw in ['drop', 'drop 3', 'drop all', 'clear', 'drop q3 and q4']) {
        final c = QueueCommand.parse(raw);
        expect(c.drop, isFalse, reason: raw);
        expect(c.understood, isFalse, reason: raw);
      }
    });

    test('the router hands the words after "queue" to the command', () {
      expect(route('queue drop q3', _inventory).argument, 'drop q3');
      expect(route('queue', _inventory).argument, isNull);
    });
  });

  group('what counts as naming a room', () {
    test('the repository slug names it, like the folder does', () {
      const targets = [
        RouteTarget(
          epk: 'pc',
          roomId: 'main',
          label: 'work',
          repository: 'pungggi/remote_pi',
        ),
      ];
      final d = route('tell remote_pi to rebase onto main', targets);
      expect(d.intent, ManagerIntent.delegate);
      expect(d.target, targets.single);
    });

    test('the same repo folder on two PCs is ambiguous, so nobody is picked', () {
      const targets = [
        RouteTarget(epk: 'pc', roomId: 'main', label: 'relay', peer: 'work-pc'),
        RouteTarget(epk: 'laptop', roomId: 'main', label: 'relay', peer: 'laptop'),
      ];
      final d = route('tell relay to ship it', targets);
      expect(d.intent, ManagerIntent.escalate);
      expect(d.target, isNull);
    });
  });

  group('stopping needs one target too', () {
    const twoRelays = [
      RouteTarget(epk: 'pc', roomId: 'relay', label: 'relay', peer: 'work-pc'),
      RouteTarget(epk: 'laptop', roomId: 'relay', label: 'relay', peer: 'laptop'),
    ];

    test('"stop relay" with two relay rooms asks instead of picking one', () {
      // It used to come back as sessionControl with no target, leaving the
      // caller to guess. Stopping the wrong session is worse than asking.
      final d = route('stop relay', twoRelays);
      expect(d.intent, ManagerIntent.escalate);
      expect(d.target, isNull);
    });

    test('"stop relay" with one relay room still names it', () {
      final d = route('stop relay', [twoRelays.first]);
      expect(d.intent, ManagerIntent.sessionControl);
      expect(d.argument, 'stop');
      expect(d.target, twoRelays.first);
    });
  });
}
