"""A nominal session duration never closes the link of a possibly airborne aircraft."""
import pytest

from neo2_control.controller import ControlSupervisor,DecisionJournal
from neo2_control.session import AIRBORNE_EXTENSION_SECONDS,session_deadline_passed
from test_yaw_trial import YawWorld,airborne


class Channel:
    def __init__(self,airborne):self.airborne=airborne
    def possibly_airborne(self):return self.airborne


@pytest.mark.parametrize('now,channel,passed',[
    (99.,Channel(False),False),
    (100.,Channel(False),True),
    (100.,None,True),
    (100.,Channel(True),False),
    (100.+AIRBORNE_EXTENSION_SECONDS-.1,Channel(True),False),
    (100.+AIRBORNE_EXTENSION_SECONDS,Channel(True),True),
])
def test_deadline_extends_only_while_possibly_airborne_and_stays_bounded(now,channel,passed):
    assert session_deadline_passed(now,100.,channel) is passed


def test_channel_remembers_last_known_activity_through_stale_telemetry(tmp_path):
    world=YawWorld();world.feed();world.attest()
    journal=DecisionJournal(tmp_path/'extension.jsonl')
    try:
        controller=ControlSupervisor(journal,mode='simulate',backend=world.backend,
            clock=lambda:world.now,yaw_trial=True)
        controller.handle('open')
        assert world.channel.possibly_airborne() is False
        airborne(world,controller)
        assert world.channel.possibly_airborne() is True
        # Telemetry stops: the observer drops its sample, the memory stays.
        world.now+=5.;world.channel.update_observations(None,[],[],[],world.now)
        assert world.channel.possibly_airborne() is True
        world.now+=.01;world.phase=0;world.feed()
        assert world.channel.possibly_airborne() is False
    finally:journal.close()
