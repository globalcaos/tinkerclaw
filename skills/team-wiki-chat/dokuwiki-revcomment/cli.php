<?php
/**
 * Revision comments from the command line (run as the web user):
 *   sudo -u www-data php <wiki>/bin/plugin.php revcomment list <page>
 *   sudo -u www-data php <wiki>/bin/plugin.php revcomment save <page> <file> "<summary>"
 *   sudo -u www-data php <wiki>/bin/plugin.php revcomment resolve <page> <comment id|sent|all>...
 * save goes through DokuWiki, so the page history shows the change under the plugin's agentuser setting.
 */
if (!defined('DOKU_INC')) die();

use splitbrain\phpcli\Options;

class cli_plugin_revcomment extends DokuWiki\Extension\CLIPlugin
{
    protected function setup(Options $options)
    {
        $options->setHelp('Revision comments: list them, save a revised page, clear applied comments.');
        $options->registerCommand('list', 'Print the comments of a page as JSON.');
        $options->registerArgument('page', 'Page id', true, 'list');
        $options->registerCommand('save', 'Save a file as the new text of a page (with history).');
        $options->registerArgument('page', 'Page id', true, 'save');
        $options->registerArgument('file', 'File with the new wiki text', true, 'save');
        $options->registerArgument('summary', 'Edit summary', false, 'save');
        $options->registerCommand('apply', 'Send the pending comments of a page to the agent (same as the Apply button).');
        $options->registerArgument('page', 'Page id', true, 'apply');
        $options->registerCommand('resolve', 'Remove applied comments: ids, "sent" or "all".');
        $options->registerArgument('page', 'Page id', true, 'resolve');
        $options->registerArgument('which', 'Comment ids, sent or all', true, 'resolve');
    }

    protected function main(Options $options)
    {
        global $INPUT;
        $args = $options->getArgs();
        $id = cleanID($args[0] ?? '');
        if ($id === '' || !page_exists($id)) {
            $this->error("No such page: " . ($args[0] ?? ''));
            return 1;
        }
        $h = plugin_load('helper', 'revcomment');
        switch ($options->getCmd()) {
            case 'list':
                echo json_encode($h->load($id), JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES) . "\n";
                return 0;
            case 'save':
                $text = @file_get_contents($args[1]);
                if ($text === false || trim($text) === '') {
                    $this->error("Empty or unreadable file: {$args[1]}");
                    return 1;
                }
                $INPUT->server->set('REMOTE_USER', $this->getConf('agentuser'));
                saveWikiText($id, cleanText($text), $args[2] ?? 'Revision comments applied');
                $this->success("Saved $id");
                return 0;
            case 'apply':
                $batch = $h->apply($id, 'cli');
                if ($batch === null) {
                    $this->error("No pending comments on $id");
                    return 1;
                }
                $this->success("Queued $batch for the agent");
                return 0;
            case 'resolve':
                $which = array_slice($args, 1);
                $before = $h->load($id);
                $keep = array_filter($before, function ($c) use ($which) {
                    if (in_array('all', $which, true)) return false;
                    if (in_array('sent', $which, true) && ($c['state'] ?? '') === 'sent') return false;
                    return !in_array($c['id'], $which, true);
                });
                $h->store($id, $keep);
                $this->success(sprintf('Removed %d of %d comments on %s', count($before) - count($keep), count($before), $id));
                return 0;
        }
        echo $options->help();
        return 0;
    }
}
