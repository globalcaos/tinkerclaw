<?php
/**
 * Revision comments: storage shared by the page actions and the command line.
 *
 * One JSON list per page in data/meta/<page>.revcomments. Apply writes one JSON file per press into
 * data/tmp/revcomment-queue/, which the relay on this server hands to the agent.
 */
if (!defined('DOKU_INC')) die();

class helper_plugin_revcomment extends DokuWiki_Plugin
{
    public function file($id)
    {
        return metaFN($id, '.revcomments');
    }

    public function load($id)
    {
        $f = $this->file($id);
        if (!file_exists($f)) return [];
        $list = json_decode(io_readFile($f, false), true);
        return is_array($list) ? $list : [];
    }

    public function store($id, $list)
    {
        $f = $this->file($id);
        if (!$list) {
            if (file_exists($f)) @unlink($f);
            return true;
        }
        return io_saveFile($f, json_encode(array_values($list), JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES));
    }

    public function queueDir()
    {
        global $conf;
        $dir = $conf['tmpdir'] . '/revcomment-queue';
        if (!is_dir($dir)) {
            @mkdir($dir, 0755, true);
            @chmod($dir, 0755);
        }
        return $dir;
    }

    /** Mark every pending note of the page as sent and queue one request for the agent. Returns the batch id or null. */
    public function apply($id, $user)
    {
        $list = $this->load($id);
        $batch = date('Ymd-His') . '-' . substr(md5(uniqid('', true)), 0, 6);
        $sent = [];
        foreach ($list as &$c) {
            if (($c['state'] ?? 'pending') !== 'pending') continue;
            $c['state'] = 'sent';
            $c['batch'] = $batch;
            $sent[] = $c;
        }
        unset($c);
        if (!$sent) return null;
        $job = [
            'batch' => $batch,
            'page' => $id,
            'title' => p_get_first_heading($id) ?: $id,
            'url' => wl($id, '', true),
            'source' => wikiFN($id),
            'pressedBy' => $user,
            'pressedAt' => date('c'),
            'comments' => $sent,
        ];
        $f = $this->queueDir() . '/' . $batch . '.json';
        if (!io_saveFile($f, json_encode($job, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES))) return null;
        @chmod($f, 0644);
        $this->store($id, $list);
        return $batch;
    }
}
