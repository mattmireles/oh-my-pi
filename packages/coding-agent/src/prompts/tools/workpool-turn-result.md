Pool `{{pool}}` · agent `{{agent}}` · batch `{{batch}}` {{status}} ({{count}} item{{ "s" if multiple }}):
{% for item in items %}
- [{{ item.id }}] {{ item.status }} — {{ item.text }}
{% endfor %}
{% if managed %}
<managed state="{{managed.state}}"{% if managed.class %} class="{{managed.class}}"{% endif %}{% if managed.tier %} tier="{{managed.tier}}"{% endif %}{% if managed.reason %} reason="{{managed.reason}}"{% endif %} chosen="{{managed.chosen}}" served="{{managed.served}}" usage="{{managed.usage}}" />
{% endif %}
{{output}}
{% if remaining %}{{remaining}} item(s) still queued or running in this pool.{% else %}Pool queue drained.{% endif %} Transcript: history://{{agent}} · full output: agent://{{agent}}
