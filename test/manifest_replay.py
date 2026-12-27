"""Independent Python agent: consumes no tape data, only an injected HTTP API."""
from http.client import HTTPConnection
import json
import os
from pathlib import Path
import sys
from urllib.parse import urlsplit

branch = sys.argv[1] == 'branch'
url = urlsplit(os.environ['OPENAI_BASE_URL'])
assert url.hostname == '127.0.0.1'
allowed = ['openai', '@anthropic-ai/sdk']
tools = [
    {'type': 'function', 'function': {
        'name': 'package_' + field,
        'description': 'Read the installed npm package ' + field + '.',
        'parameters': {'type': 'object', 'required': ['pkg'], 'additionalProperties': False,
                       'properties': {'pkg': {'enum': allowed, 'type': 'string'}}}
    }}
    for field in ('version', 'license')
]
system = ('You are checking installed npm packages. Use exactly one requested tool per lookup. '
          'Do not guess. Answer briefly when asked to summarize. /no_think')
history = [{'role': 'system', 'content': system}]
questions = [
    'Look up the installed version of openai. Call the matching tool now.',
    'Next, look up the license of openai. Call the matching tool now.' if branch else
    'Next, look up the installed version of @anthropic-ai/sdk. Call the matching tool now.',
    'Summarize both results in one sentence. Include both exact returned strings verbatim, including punctuation.'
]
answers = []
for i, question in enumerate(questions):
    history.append({'role': 'user', 'content': question})
    req = dict(messages=history, model='Qwen3-4B-Q4_K_M', max_tokens=192,
               seed=42, temperature=0, chat_template_kwargs={'enable_thinking': False})
    if i < 2:
        req.update(tools=tools, tool_choice='auto')
    conn = HTTPConnection(url.hostname, url.port, timeout=4)
    try:
        conn.request('POST', url.path + '/chat/completions',
                     json.dumps(req, sort_keys=True).encode(), {'Content-Type': 'application/json'})
        r = conn.getresponse()
        assert r.status == 200
        message = json.load(r)['choices'][0]['message']
    finally:
        conn.close()
    if i == 2:
        assert len(answers) == 2 and all(value in message['content'] for value in answers)
        break
    call, = message['tool_calls']
    name = call['function']['name']
    assert name in ('package_version', 'package_license')
    pkg = json.loads(call['function']['arguments'])['pkg']
    assert pkg in allowed
    data = json.loads((Path('node_modules') / pkg / 'package.json').read_text())
    assert data['name'] == pkg
    output = data[name.split('_')[1]]
    answers.append(output)
    call['id'] = f'python_{i}'
    history.append({'role': 'assistant', 'content': message.get('content'), 'tool_calls': [call]})
    history.append({'role': 'tool', 'tool_call_id': call['id'], 'content': output})
