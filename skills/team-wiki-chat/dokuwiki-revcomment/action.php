<?php
/**
 * Revision comments: page data for the browser, and the add / delete / apply calls.
 * Only a logged-in user who may edit the page sees or changes its comments.
 */
if (!defined('DOKU_INC')) die();

class action_plugin_revcomment extends DokuWiki_Action_Plugin
{
    public function register(Doku_Event_Handler $controller)
    {
        $controller->register_hook('DOKUWIKI_STARTED', 'AFTER', $this, 'jsinfo');
        $controller->register_hook('AJAX_CALL_UNKNOWN', 'BEFORE', $this, 'ajax');
    }

    private function allowed($id)
    {
        global $INPUT;
        return $id !== '' && $INPUT->server->str('REMOTE_USER') !== ''
            && page_exists($id) && auth_quickaclcheck($id) >= AUTH_EDIT;
    }

    public function jsinfo(Doku_Event $event)
    {
        global $JSINFO, $ID, $INPUT;
        if ($INPUT->str('do', 'show') !== 'show' || !$this->allowed($ID)) return;
        $JSINFO['revcomment'] = [
            'comments' => plugin_load('helper', 'revcomment')->load($ID),
            'sectok' => getSecurityToken(),
            'agent' => $this->getConf('agent'),
        ];
    }

    public function ajax(Doku_Event $event)
    {
        if ($event->data !== 'plugin_revcomment') return;
        $event->preventDefault();
        $event->stopPropagation();
        global $INPUT;
        header('Content-Type: application/json');

        $id = cleanID($INPUT->post->str('id'));
        if (!checkSecurityToken() || !$this->allowed($id)) {
            http_status(403);
            echo json_encode(['error' => 'Log in with edit rights on this page.']);
            return;
        }
        $user = $INPUT->server->str('REMOTE_USER');
        $h = plugin_load('helper', 'revcomment');
        $list = $h->load($id);
        $act = $INPUT->post->str('act');

        if ($act === 'add') {
            $note = trim($INPUT->post->str('note'));
            $quote = trim($INPUT->post->str('quote'));
            if ($note === '' || $quote === '') {
                http_status(400);
                echo json_encode(['error' => 'A comment needs selected text and a note.']);
                return;
            }
            $list[] = [
                'id' => substr(md5(uniqid('', true)), 0, 8),
                'quote' => mb_substr($quote, 0, 2000),
                'occ' => max(0, $INPUT->post->int('occ')),
                'before' => mb_substr($INPUT->post->str('before'), -80),
                'after' => mb_substr($INPUT->post->str('after'), 0, 80),
                'image' => mb_substr($INPUT->post->str('image'), 0, 300),
                'section' => mb_substr($INPUT->post->str('section'), 0, 200),
                'note' => mb_substr($note, 0, 4000),
                'user' => $user,
                'at' => date('c'),
                'state' => 'pending',
            ];
            $h->store($id, $list);
        } elseif ($act === 'delete') {
            $cid = $INPUT->post->str('cid');
            $list = array_values(array_filter($list, function ($c) use ($cid) { return $c['id'] !== $cid; }));
            $h->store($id, $list);
        } elseif ($act === 'apply') {
            $batch = $h->apply($id, $user);
            if ($batch === null) {
                http_status(409);
                echo json_encode(['error' => 'No new comments to send.']);
                return;
            }
            $list = $h->load($id);
            echo json_encode(['ok' => true, 'batch' => $batch, 'comments' => $list]);
            return;
        } elseif ($act !== 'list') {
            http_status(400);
            echo json_encode(['error' => 'Unknown action.']);
            return;
        }
        echo json_encode(['ok' => true, 'comments' => $list]);
    }
}
