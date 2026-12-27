"""A dependency-free HTTP agent to exercise the CLI contract outside Node."""
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from http.client import HTTPConnection
import codecs
import json
import os
from pathlib import Path
import sys
from urllib.parse import urlsplit

api, fmt, mode = sys.argv[1:4]
stream = fmt == 'sse'
URL = urlsplit(os.environ['ANTHROPIC_BASE_URL' if api == 'messages' else 'OPENAI_BASE_URL'])
assert URL.hostname == '127.0.0.1'
route = {'chat': '/chat/completions', 'messages': '/v1/messages', 'responses': '/responses'}[api]
history = [{'role': 'user', 'content': 'Read the two public SDK manifests. 检查软件包。'}]
schema = {'type': 'object', 'properties': {'pkg': {'type': 'string', 'enum': ['openai', '@anthropic-ai/sdk']}}, 'required': ['pkg']}
tools = []
for key in ('package_version', 'package_license'):
    spec = {'name': key, 'parameters': schema}
    tools.append({'chat': {'type': 'function', 'function': spec},
                  'responses': {'type': 'function', **spec},
                  'messages': {'name': key, 'input_schema': schema}}[api])


def execute(call):
    name, args, identifier = call
    assert name in ('package_version', 'package_license')
    pkg = args['pkg']
    assert pkg in schema['properties']['pkg']['enum']
    data = json.loads((Path('node_modules') / pkg / 'package.json').read_text())
    assert data['name'] == pkg
    return identifier, data[name.split('_')[1]]


def events(text):
    for frame in text.replace('\r\n', '\n').split('\n\n'):
        value = '\n'.join(s[5:].lstrip(' ') for s in frame.splitlines() if s.startswith('data:'))
        if not value or value == '[DONE]':
            continue
        yield json.loads(value)


def assemble(text):
    if not stream:
        return json.loads(text)
    if api == 'responses':
        return next(r['response'] for r in events(text) if r['type'] == 'response.completed')
    if api == 'messages':
        content, parts = [], {}
        for r in events(text):
            i = r.get('index', 0)
            if r['type'] == 'content_block_start':
                content.append(r['content_block'])
                parts[i] = ''
            if r['type'] == 'content_block_delta':
                delta = r['delta']
                if 'partial_json' in delta:
                    parts[i] += delta['partial_json']
                if 'text' in delta:
                    content[i]['text'] += delta['text']
            if r['type'] == 'content_block_stop' and parts[i]:
                content[i]['input'] = json.loads(parts[i])
        return {'content': content}
    calls, out = [], ''
    for row in events(text):
        for choice in row.get('choices', []):
            delta = choice['delta']
            out += delta.get('content') or ''
            for c in delta.get('tool_calls', []):
                if 'id' in c:
                    calls.append({'id': c['id'], 'type': 'function', 'function': c['function']})
                else:
                    calls[c['index']]['function']['arguments'] += c['function']['arguments']
    return {'choices': [{'message': {'role': 'assistant', 'content': out or None, 'tool_calls': calls}}]}


def query(step):
    model = 'branch-model' if mode in ('branch', 'rebranch') and step >= 8 else 'control-model'
    body = {'model': model, 'tools': tools, 'stream': stream,
            'input' if api == 'responses' else 'messages': deepcopy(history),
            'metadata': {'turn': str(step)}}
    if api == 'messages':
        body['max_tokens'] = 256
    if step == 6 and mode == 'field':
        body['metadata']['turn'] = 'private-field-change'
    if step == 5 and mode == 'conflict':
        body = json.loads(json.dumps(body).replace('dynamic_1_0', 'dynamic_1_999'))
    if step == 7 and mode == 'swap':
        body = json.loads(json.dumps(body).replace('dynamic_1_0', 'dynamic_1_1', 1))
    req = json.dumps(body, ensure_ascii=False, sort_keys=mode != 'base').encode()
    conn = HTTPConnection(URL.hostname, URL.port, timeout=8)
    try:
        conn.request('POST', URL.path + route, req, {'Content-Type': 'application/json; charset=utf-8'})
        response = conn.getresponse()
        if response.status != 200:
            sys.exit(7)
        decoder = codecs.getincrementaldecoder('utf-8')('strict')
        chunks = []
        while True:
            b = response.read(7)
            if not b:
                break
            chunks.append(decoder.decode(b))
        chunks.append(decoder.decode(b'', final=True))
        return assemble(''.join(chunks))
    finally:
        conn.close()


with ThreadPoolExecutor(max_workers=2) as executor:
    for n in range(1, 14 if mode == 'extra' else 13):
        msg = query(n)
        calls, answer = [], None

        def identify(obj, field='id'):
            if mode not in ('base', 'branch'):
                obj[field] = f'dynamic_{n}_{len(calls)}'
            return obj[field]

        if api == 'chat':
            a = msg['choices'][0]['message']
            answer = a.get('content')
            for c in a.get('tool_calls', []):
                f = c['function']
                calls.append((f['name'], json.loads(f['arguments']), identify(c)))
            history.append(a)
        elif api == 'responses':
            for item in msg['output']:
                if item['type'] == 'function_call':
                    calls.append((item['name'], json.loads(item['arguments']), identify(item, 'call_id')))
                else:
                    answer = item['content'][0]['text']
                history.append(item)
        else:
            for c in msg['content']:
                if c['type'] == 'tool_use':
                    calls.append((c['name'], c['input'], identify(c)))
                else:
                    answer = c['text']
            history.append({'role': 'assistant', 'content': msg['content']})

        if n == 12:
            assert answer == '完成 ✓'
            continue
        assert len(calls) == (1 if n == 8 and mode in ('branch', 'rebranch') else 2)
        results = list(executor.map(execute, calls))
        if api == 'chat':
            history.extend({'role': 'tool', 'tool_call_id': k, 'content': v} for k, v in results)
        if api == 'responses':
            history.extend({'type': 'function_call_output', 'call_id': k, 'output': v} for k, v in results)
        if api == 'messages':
            history.append({'role': 'user', 'content': [
                {'type': 'tool_result', 'tool_use_id': k, 'content': v} for k, v in results]})
        if mode == 'short' and n == 9:
            break
