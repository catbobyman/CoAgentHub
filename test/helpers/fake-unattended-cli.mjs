const exitCode = Number(process.env.COAGENT_DEMO_FAKE_EXIT_CODE ?? '0');

if (exitCode === 0) {
  process.stdout.write(
    JSON.stringify({
      task: { id: 'tsk_demo', status: 'completed' },
      invocation: process.argv.slice(2),
    }),
  );
} else {
  process.stderr.write('fake coagent diagnostic\n');
  process.exitCode = exitCode;
}
