#target photoshop

(function () {
    if (!app.documents.length) { alert('请先打开文档并框选需要编辑或扩图的区域。'); return; }
    try {
        new ExternalObject('lib:PlugPlugExternalObject');
        var event = new CSXSEvent();
        event.type = 'org.studio.aiimg.quick';
        event.scope = 'APPLICATION';
        event.dispatch();
    } catch (_) {
        alert('无法通知“AI 图像工坊”面板。请先打开面板，再手动选择“选区编辑”或“扩图”。');
    }
}());
